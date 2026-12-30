const result = await Bun.build({
  entrypoints: ["src/client/main.tsx"],
  outdir: "public/assets",
  target: "browser",
  minify: true,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log("client built:", result.outputs.map((o) => o.path).join(", "));

export {};
