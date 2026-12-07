import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Option, Schema } from "effect";

import {
  InstanceInfrastructureError,
  instanceRequest as request,
  instanceResponse as decode,
} from "./instance-api.js";

export interface ContainerProps {
  readonly accountId: string;
  readonly workerName: string;
  readonly className: string;
}

export interface ContainerAttributes extends ContainerProps {
  readonly applicationId: string;
  readonly applicationName: string;
  readonly namespaceId: string;
}

type ContainerResource = Resource<
  "Scwrap.InstanceContainer",
  ContainerProps,
  ContainerAttributes
>;

export const InstanceContainer = Resource<ContainerResource>(
  "Scwrap.InstanceContainer"
);

const Application = Schema.Struct({
  durable_objects: Schema.Struct({ namespace_id: Schema.String }),
  id: Schema.String,
  name: Schema.String,
  scheduling_policy: Schema.String,
});

const Settings = Schema.Struct({
  bindings: Schema.Array(
    Schema.Struct({
      class_name: Schema.optionalKey(Schema.String),
      namespace_id: Schema.optionalKey(Schema.String),
      script_name: Schema.optionalKey(Schema.String),
      type: Schema.String,
    })
  ),
});

const namespace = Effect.fn("InstanceContainer.namespace")(function* namespace(
  props: ContainerProps
) {
  const response = yield* request(
    props.accountId,
    "GET",
    `/workers/scripts/${encodeURIComponent(props.workerName)}/settings`
  );

  if (response.status === 404) {
    return yield* new InstanceInfrastructureError({
      message: `Worker ${props.workerName} is missing. Install the shared Worker through the instance installer before attaching its Container.`,
    });
  }

  const settings = yield* decode(Settings)(response);

  const binding = settings.bindings.find(
    (candidate) =>
      candidate.type === "durable_object_namespace" &&
      candidate.class_name === props.className &&
      (candidate.script_name === undefined ||
        candidate.script_name === props.workerName)
  );

  if (binding?.namespace_id === undefined) {
    return yield* new InstanceInfrastructureError({
      message: `Worker ${props.workerName} has no local Durable Object namespace for ${props.className}. Fix the platform bindings before attaching its Container.`,
    });
  }

  return binding.namespace_id;
});

const attributes = Effect.fn("InstanceContainer.attributes")(
  function* attributes(
    props: ContainerProps,
    name: string,
    namespaceId: string,
    application: typeof Application.Type
  ) {
    if (
      application.name !== name ||
      application.scheduling_policy !== "durable_object" ||
      application.durable_objects.namespace_id !== namespaceId
    ) {
      return yield* new InstanceInfrastructureError({
        message: `Container ${application.id} does not match the instance name, current scheduling policy and namespace. Refusing adoption, migration or deletion.`,
      });
    }

    return {
      ...props,
      applicationId: application.id,
      applicationName: name,
      namespaceId,
    };
  }
);

const applicationName = (id: string, instanceId: string) =>
  createPhysicalName({ id, instanceId, lowercase: true });

export const instanceContainerProvider = Provider.succeed(InstanceContainer, {
  delete: Effect.fn("InstanceContainer.delete")(function* remove({ output }) {
    const path = `/containers/applications/${encodeURIComponent(output.applicationId)}`;
    const response = yield* request(output.accountId, "GET", path);

    if (response.status === 404) {
      return;
    }

    yield* attributes(
      output,
      output.applicationName,
      output.namespaceId,
      yield* decode(Application)(response)
    );

    yield* request(output.accountId, "DELETE", path);
  }),
  diff: ({ news, olds }) =>
    Effect.succeed(
      isResolved(news) &&
        (news.accountId !== olds.accountId ||
          news.workerName !== olds.workerName ||
          news.className !== olds.className)
        ? { action: "replace" }
        : undefined
    ),
  read: Effect.fn("InstanceContainer.read")(function* read({
    id,
    instanceId,
    olds,
    output,
  }) {
    if (output === undefined) {
      return output;
    }

    const response = yield* request(
      output.accountId,
      "GET",
      `/containers/applications/${encodeURIComponent(output.applicationId)}`
    );

    if (response.status === 404) {
      return Option.getOrUndefined(Option.none<ContainerAttributes>());
    }

    return yield* attributes(
      olds,
      yield* applicationName(id, instanceId),
      yield* namespace(olds),
      yield* decode(Application)(response)
    );
  }),
  reconcile: Effect.fn("InstanceContainer.reconcile")(function* reconcile({
    id,
    instanceId,
    news,
  }) {
    const name = yield* applicationName(id, instanceId);
    const namespaceId = yield* namespace(news);

    const response = yield* request(
      news.accountId,
      "GET",
      "/containers/applications"
    );

    const applications = yield* decode(
      Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))
    )(response);

    const existing = applications.find(
      (application) => application.name === name
    );

    if (existing !== undefined) {
      const found = yield* request(
        news.accountId,
        "GET",
        `/containers/applications/${encodeURIComponent(existing.id)}`
      );

      return yield* attributes(
        news,
        name,
        namespaceId,
        yield* decode(Application)(found)
      );
    }

    const created = yield* request(
      news.accountId,
      "POST",
      "/containers/applications",
      {
        durable_objects: {
          class_name: news.className,
          script_name: news.workerName,
        },
        name,
        scheduling_policy: "durable_object",
      }
    );

    return yield* attributes(
      news,
      name,
      namespaceId,
      yield* decode(Application)(created)
    );
  }),
});
