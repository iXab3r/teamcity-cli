import assert from "node:assert/strict";
import test from "node:test";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { createTestRuntime } from "./support.js";

const server = setupServer();
test.before(() => server.listen({ onUnhandledRequest: "error" }));
test.afterEach(() => server.resetHandlers());
test.after(() => server.close());

const prefix = "defaultFilter:false,branch:(default:any),buildType:(id:Example)";
for (const [argv, resource, selector] of [
  [["builds", "list", "--job", "Example", "--number", "1.2.3", "--pinned", "true", "--failed-to-start", "true"],
    "builds", prefix + ",number:1.2.3,pinned:true,failedToStart:true"],
  ...["from", "to"].map(direction => [
    ["builds", "list", "--job", "Example", "--snapshot-dependency", direction + ":(id:101),recursive:true"],
    "builds", prefix + ",snapshotDependency:(" + direction + ":(id:101),recursive:true)"] as const),
  [["tests", "list", "--build", "101"], "tests", "build:(id:101)"],
  [["problems", "list", "--project", "Example", "--currently-failing", "true"], "problems", "affectedProject:(id:Example),currentlyFailing:true"],
  [["builds", "tests", "--test=-9007199254740993"], "testOccurrences", "test:(id:-9007199254740993)"],
  [["builds", "tests", "101", "--muted", "true", "--status", "failure"], "testOccurrences", "build:(id:101),muted:true,status:failure"],
  [["builds", "tests", "101", "--muted", "any", "--new-failure", "any"], "testOccurrences", "build:(id:101),newFailure:any,muted:any"],
  [["tests", "list", "--project", "Example", "--currently-failing", "any"], "tests", "affectedProject:(id:Example),currentlyFailing:any"],
] as const) {
  test("native selection " + selector, async t => {
    const rt = await createTestRuntime(t);
    const row = selector.includes("failedToStart:true") ? { id: 101, failedToStart: true, status: "UNKNOWN" }
      : selector.includes("muted:true") ? { id: "build:(id:101),id:2000000002", muted: true, status: "FAILURE" }
      : { id: selector.includes("from:(id:101)") ? 102 : 100 };
    server.use(http.get("*", ({ request }) => {
      const url = new URL(request.url);
      assert.equal(url.pathname, "/app/rest/" + resource);
      assert.equal(url.searchParams.get("locator"), selector + ",start:0,count:101");
      const key = { builds: "build", tests: "test", problems: "problem", testOccurrences: "testOccurrence" }[resource];
      return HttpResponse.json({ [key]: [row] });
    }));
    const result = await rt.json(rt.createCli(), [...argv, "--fields", Object.keys(row).join(",")]);
    assert.deepEqual(result, { count: 1, items: [row], hasMore: false, nextStart: null });
  });
}

test("open the exact invocation selected by new failure, including a retry", async t => {
  const rt = await createTestRuntime(t);
  const cli = rt.createCli();
  const ids = ["build:(id:101),id:2000000000", "build:(id:101),id:2000000001"];
  server.use(http.get("*", ({ request }) => {
    const url = new URL(request.url);
    if (url.pathname === "/app/rest/testOccurrences") {
      assert.equal(url.searchParams.get("locator"), "build:(id:101),newFailure:true,status:failure,start:0,count:101");
      return HttpResponse.json({ testOccurrence: ids.map(id => ({ id, newFailure: true, test: { id: "501" } })) });
    }
    const id = url.pathname.slice("/app/rest/testOccurrences/".length);
    assert.ok(ids.includes(id));
    return HttpResponse.json({ id });
  }));
  const page = await cli.execute(["builds", "tests", "101", "--status", "failure", "--new-failure", "true", "--fields", "id,newFailure,test(id)"]) as {items: {id:string}[]};
  const argv = page.items.map(({id}) => ["tests", "occurrence", id, "--fields", "id"]);
  assert.deepEqual(await rt.rpc(cli, argv), ids.map((id, i) => ({jsonrpc:"2.0", id:i, result:{id}})));
});

test("changes from dependencies include an upstream-only change", async t => {
  const rt = await createTestRuntime(t);
  const cli = rt.createCli();
  server.use(http.get("*/app/rest/changes", ({request}) => {
    const locator = new URL(request.url).searchParams.get("locator");
    const inherited = locator === "build:(id:101),changesFromDependencies:true,start:0,count:101";
    assert.ok(inherited || locator === "build:(id:101),changesFromDependencies:false,start:0,count:101");
    return HttpResponse.json({ change: inherited ? [{id:1},{id:2}] : [{id:1}] });
  }));
  for (const [value, expected] of [["false", [1]], ["true", [1,2]]] as const) {
    const page = await cli.execute(["builds","changes","101","--changes-from-dependencies",value,"--fields","id"]) as {items:{id:number}[]};
    assert.deepEqual(page.items.map(row => row.id), expected);
  }
});

for (const path of [[], ["dist"]]) test("continue an artifact directory " + path.join("/"), async t => {
  const rt = await createTestRuntime(t);
  const cli = rt.createCli();
  const argv = ["builds","artifacts", path.length ? "children" : "list", "101", ...path, "--limit","1","--fields","name"];
  server.use(http.get("*", ({request}) => {
    const url = new URL(request.url);
    assert.equal(url.pathname, ["/app/rest/builds/id:101/artifacts", ...path].join("/"));
    const locator = url.searchParams.get("locator");
    const first = locator === "hidden:any,count:2,browseArchives:true";
    assert.ok(first || locator === "hidden:any,count:2,browseArchives:true,start:1");
    return HttpResponse.json({file:(first ? ["a","b"] : ["b"]).map(name => ({name}))});
  }));
  const first = await cli.execute(argv) as {nextStart:number;items:{name:string}[]};
  assert.deepEqual(first.items,[{name:"a"}]);
  assert.deepEqual(await cli.execute([...argv,"--start",String(first.nextStart)]), {count:1,items:[{name:"b"}],hasMore:false});
});
