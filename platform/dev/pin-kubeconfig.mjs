import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";

// Pins the local cluster the development backend runs Agent Runtime and code
// sandboxes on. Deliberately not a Tilt-owned YAML resource: `tilt down` must
// not delete another workspace's PVCs.
const context = process.argv[2];
if (!["orbstack", "docker-desktop", "kind-kind", "kind-archestra", "colima"].includes(context)) {
  throw new Error("The development backend requires an explicitly allowed local Kubernetes context");
}
// Freeze the selected local context. A later `gcloud get-credentials` must not
// redirect this running development backend to another cluster.
const cacheDirectory = new URL("../node_modules/.cache/", import.meta.url);
await mkdir(cacheDirectory, { recursive: true });
await writeFile(
  new URL("orchestrator.kubeconfig", cacheDirectory),
  kubectl(["config", "view", "--minify", "--flatten", "--raw"]),
  { mode: 0o600 },
);
const storageClasses = JSON.parse(kubectl(["get", "storageclass", "-o", "json"]));
if (!storageClasses.items.some((item) =>
  item.metadata.annotations?.["storageclass.kubernetes.io/is-default-class"] === "true" ||
  item.metadata.annotations?.["storageclass.beta.kubernetes.io/is-default-class"] === "true"
)) {
  throw new Error("Agent Runtime requires a default Kubernetes StorageClass. Configure dynamic volume provisioning on your local cluster first.");
}
console.log(`Pinned the ${context} context for the development backend.`);

function kubectl(args, input) {
  const result = spawnSync("kubectl", ["--context", context, ...args], {
    input,
    encoding: "utf8",
    timeout: 200_000,
  });
  if (result.error || result.status !== 0) throw new Error(result.stderr || String(result.error));
  return result.stdout;
}
