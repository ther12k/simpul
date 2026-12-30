const result = await Bun.build({
  entrypoints: ["src/client/main.tsx"],
  outdir: "public/assets",
  target: "browser",
  conditions: ["bun"], // lugas git dep: src via bun condition, dist not in git (#583)
  minify: true,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log("client built:", result.outputs.map((o) => o.path).join(", "));

export {};
