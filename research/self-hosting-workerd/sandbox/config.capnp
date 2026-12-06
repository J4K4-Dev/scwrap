using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .worker),
    (name = "do-storage", disk = (path = "/tmp/scwrap-spike-sandbox", writable = true)),
  ],
  sockets = [(name = "http", address = "127.0.0.1:8799", http = (), service = "main")],
);
const worker :Workerd.Worker = (
  modules = [(name = "index.js", esModule = embed "index.js")],
  compatibilityDate = "2026-11-12",
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [(className = "Runner", uniqueKey = "spike-runner", enableSql = true)],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [(name = "LOADER", workerLoader = ())],
);
