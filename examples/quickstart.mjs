// TypeScript SDK quickstart: write, conditional edit, revert and search. From the repository root:
//   npm install --prefix examples --no-save --no-package-lock @mirabase/sdk   # the published SDK, once
//   eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)" && node examples/quickstart.mjs
// When the published package is not installed, it uses the SDK built from this checkout
// (pnpm install && pnpm --filter @mirabase/sdk build).
const { Mirabase } = await import("@mirabase/sdk").catch((error) => {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  return import("../sdk/dist/index.js").catch(() => {
    console.error("No Mirabase SDK here: run 'npm install --prefix examples --no-save --no-package-lock @mirabase/sdk' first (examples/README.md)");
    process.exit(1);
  });
});

const mb = new Mirabase({ baseUrl: process.env.MIRABASE_API_URL });
const path = "/notes/launch-ts.md";

const v1 = await mb.files.write(path, "The launch is on March 14.\nTina owns the checklist.\n", { contentType: "text/markdown" });
const file = await mb.files.read(path);
const v2 = await mb.files.edit(path, { old_text: "March 14", new_text: "March 21" }, { ifMatch: file.etag });
console.log("versions:", v1.version_id, "->", v2.version_id);

const reverted = await mb.files.revert(path, v1.version_id);
console.log("reverted to a new version:", reverted.latest_version_id);

const hits = await mb.search("who owns the checklist?");
console.log("top hit:", hits[0]?.path);
