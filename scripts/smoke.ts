/** Manual smoke against a running server: bun run smoke [baseUrl] */
const base = process.argv[2] ?? "http://localhost:3000/";
const health = await (await fetch(`${base}health`)).json();
console.log("health", health);
const fd = new FormData();
fd.append("file", new File(["hello"], "hello.txt", { type: "text/plain" }));
console.log("upload", await (await fetch(`${base}api/upload`, { method: "POST", body: fd })).json());
console.log("SMOKE-OK");

export {};
