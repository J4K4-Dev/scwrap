using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "release", worker = .release),
    (name = "uploader", worker = (modules = [(name = "uploader.mjs", esModule = embed "uploader.mjs")], compatibilityDate = "2026-11-12", bindings = [(name = "ARTIFACTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\": \"results\"}")))])),
    (name = "data", disk = (path = "/tmp/scwrap-spike-platform", writable = true)),
    (name = "blobs", bucket = (path = "r2", localDisk = "data")),
    (name = "r2", worker = (modules = [(name = "r2.js", bundled = "/workerd/r2.js")], compatibilityDate = "2026-11-12", bindings = [(name = "BLOBS", service = "blobs")])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:8798", http = (), service = "release"), (name = "store", address = "127.0.0.1:8797", http = (), service = "uploader")],
);
const release :Workerd.Worker = (
  modules = [
    (name = "main.mjs", esModule = embed "main.mjs"),
    (name = "scwrap-sdk.mjs", esModule = embed "scwrap-sdk.mjs"),
    (name = "installed-releases.mjs", esModule = embed "installed-releases.mjs"),
  ],
  compatibilityDate = "2026-11-12",
  durableObjectNamespaces = [
    (className = "Runner", uniqueKey = "scwrap-runner", enableSql = true),
    (className = "ProxyRelay", uniqueKey = "scwrap-proxy-relay", enableSql = true),
    (className = "DeploymentController", uniqueKey = "scwrap-inert", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "data"),
  bindings = [
    (name = "RUNNER", durableObjectNamespace = "Runner"),
    (name = "PROXY_RELAY", durableObjectNamespace = "ProxyRelay"),
    (name = "LOADER", workerLoader = ()),
    (name = "RESULTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\": \"run-results\"}"))),
    (name = "ARTIFACTS", r2Bucket = (name = "r2", props = (json = "{\"bucket\": \"results\"}"))),
    (name = "GRANTS", text = "{}"),
    (name = "INSTANCE_URL", text = "http://127.0.0.1:8798"),
    (name = "RUN_TOKEN_SHA256", text = "ceac47edf977a5ce61536781e6f8745e21849915d865441b1f6f30f5e519872b"),
    (name = "RESULT_RETENTION_DAYS", text = "30"),
  ],
);
