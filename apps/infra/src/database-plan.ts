import type { PlannedResource } from "alchemy/Events";

export const assertSafeDatabasePlan = (
  resources: readonly PlannedResource[]
) => {
  for (const resource of resources) {
    if (
      resource.resourceType === "Planetscale.PostgresDatabase" &&
      (resource.action === "replace" ||
        resource.action === "delete" ||
        resource.action === "orphaned")
    ) {
      throw new Error(
        `Refusing ${resource.action} of ${resource.fqn}: PlanetScale data must be preserved. Ask the owner for a separately reviewed recovery plan.`
      );
    }
  }
};
