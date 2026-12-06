import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

// Change-method R3-8 item 3: the gateway's closed enums are GENERATED from the
// TypeScript unions, never written by hand. Each `<!-- enum:NAME -->` block of
// docs/api/returns-gateway.md must equal what this test renders from the
// union's own module: the members (read by the type checker from the union
// type itself), in the order of the const list the union is built from, each
// with that member's own doc comment. A code added to, removed from or
// re-described in the union fails here until the doc is regenerated:
//
//   UPDATE_GATEWAY_DOC=1 npx vitest run tests/gatewayDoc.test.ts
//
// It also fails when a gateway route exists that the doc does not describe.

const ROOT = resolve(__dirname, "..");
const DOC = join(ROOT, "docs/api/returns-gateway.md");

/** Each enum: the union type, and the const list it is built from (declaration order + descriptions). */
const ENUMS = [
  { block: "refusal", file: "lib/methodChange/refusals.ts", type: "MethodChangeRefusal", list: "METHOD_CHANGE_REFUSALS" },
  { block: "confirm-refusal", file: "lib/collection/refusals.ts", type: "CollectionConfirmRefusal", list: "COLLECTION_CONFIRM_REFUSALS" },
  { block: "collection-state", file: "lib/collection/states.ts", type: "CollectionRequestState", list: "COLLECTION_REQUEST_STATES" },
  { block: "collection-owner", file: "lib/collection/states.ts", type: "CollectionRequestOwner", list: "COLLECTION_REQUEST_OWNERS" },
  { block: "error", file: "lib/server/gateway.ts", type: "GatewayError", list: "GATEWAY_ERRORS" },
  { block: "settlement", file: "lib/methodChange/terms.ts", type: "ChangeSettlement", list: "CHANGE_SETTLEMENTS" },
  { block: "command-state", file: "lib/methodChange/states.ts", type: "MethodChangeState", list: "METHOD_CHANGE_STATES" },
  { block: "failure", file: "lib/methodChange/states.ts", type: "ChangeFailure", list: "CHANGE_FAILURES" },
  { block: "completion", file: "lib/methodChange/states.ts", type: "ChangeCompletion", list: "CHANGE_COMPLETIONS" },
  { block: "effect", file: "lib/methodChange/command.ts", type: "ChangeEffect", list: "CHANGE_EFFECTS" },
  { block: "effect-state", file: "lib/lifecycle/effects.ts", type: "EffectState", list: "EFFECT_STATES" },
  { block: "effect-resolution", file: "lib/methodChange/command.ts", type: "EffectResolution", list: "EFFECT_RESOLUTIONS" },
  { block: "submission-state", file: "lib/submissionStates.ts", type: "SubmissionState", list: "SUBMISSION_STATES" },
  { block: "method", file: "lib/lifecycle/lanes.ts", type: "LaneMethod", list: "LANE_METHODS" },
] as const;

// Only the declaring files: each union is local to its module, so nothing
// needs resolving (and the check stays fast).
/** K8: the command's public request echo (its closed fields), read from this type. */
const PUBLIC_REQUEST = { file: "lib/methodChange/request.ts", type: "PublicMethodChangeRequest" } as const;

const program = ts.createProgram(
  Array.from(new Set([...ENUMS.map((e) => join(ROOT, e.file)), join(ROOT, PUBLIC_REQUEST.file)])),
  { noResolve: true, noEmit: true, strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, skipLibCheck: true, types: [] }
);
const checker = program.getTypeChecker();

function walk(node: ts.Node, visit: (n: ts.Node) => void) {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

/** The union's members, as the type checker sees the type alias. */
function unionMembers(file: string, typeName: string): string[] {
  const source = program.getSourceFile(join(ROOT, file))!;
  let alias: ts.TypeAliasDeclaration | undefined;
  walk(source, (n) => {
    if (ts.isTypeAliasDeclaration(n) && n.name.text === typeName) alias = n;
  });
  if (!alias) throw new Error(`${file}: no type ${typeName}`);
  const type = checker.getTypeAtLocation(alias.name);
  const parts = type.isUnion() ? type.types : [type];
  return parts.map((t) => {
    if (!t.isStringLiteral()) throw new Error(`${file}: ${typeName} has a member that is not a string literal`);
    return t.value;
  });
}

/** An object type alias's property names, in declaration order. */
function propertiesOf(file: string, typeName: string): string[] {
  const source = program.getSourceFile(join(ROOT, file))!;
  let alias: ts.TypeAliasDeclaration | undefined;
  walk(source, (n) => {
    if (ts.isTypeAliasDeclaration(n) && n.name.text === typeName) alias = n;
  });
  if (!alias || !ts.isTypeLiteralNode(alias.type)) throw new Error(`${file}: no object type ${typeName}`);
  return alias.type.members.map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : "?"));
}

/** The const list's string elements in order, each with its own leading doc comment. */
function listed(file: string, listName: string): Array<{ code: string; doc: string }> {
  const source = program.getSourceFile(join(ROOT, file))!;
  const text = source.getFullText();
  let array: ts.ArrayLiteralExpression | undefined;
  walk(source, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === listName && n.initializer) {
      let init: ts.Expression = n.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (ts.isArrayLiteralExpression(init)) array = init;
    }
  });
  if (!array) throw new Error(`${file}: no const list ${listName}`);
  return array.elements.map((el) => {
    if (!ts.isStringLiteral(el)) throw new Error(`${file}: ${listName} has an element that is not a string literal`);
    const comments = (ts.getLeadingCommentRanges(text, el.pos) ?? []).filter((c) => text.slice(c.pos, c.pos + 3) === "/**");
    const last = comments[comments.length - 1];
    const doc = last
      ? text
          .slice(last.pos + 3, last.end - 2)
          .split("\n")
          .map((l) => l.replace(/^\s*\*?\s?/, "").trim())
          .filter(Boolean)
          .join(" ")
      : "";
    return { code: el.text, doc };
  });
}

function render(e: (typeof ENUMS)[number]): string {
  const rows = listed(e.file, e.list);
  const cell = (s: string) => s.replace(/\|/g, "\\|");
  return [
    `<!-- enum:${e.block} -->`,
    `Generated from \`${e.type}\` (\`${e.file}\`) by tests/gatewayDoc.test.ts — do not edit by hand.`,
    ``,
    `| value | meaning |`,
    `| --- | --- |`,
    ...rows.map((r) => `| \`${r.code}\` | ${cell(r.doc)} |`),
    `<!-- /enum:${e.block} -->`,
  ].join("\n");
}

const blockOf = (doc: string, name: string) => {
  const re = new RegExp(`<!-- enum:${name} -->[\\s\\S]*?<!-- /enum:${name} -->`);
  return re.exec(doc)?.[0] ?? null;
};

if (process.env.UPDATE_GATEWAY_DOC === "1") {
  let doc = readFileSync(DOC, "utf8");
  for (const e of ENUMS) {
    const current = blockOf(doc, e.block);
    if (!current) throw new Error(`docs/api/returns-gateway.md has no <!-- enum:${e.block} --> block to fill`);
    doc = doc.replace(current, () => render(e));
  }
  writeFileSync(DOC, doc);
}

describe("docs/api/returns-gateway.md", () => {
  const doc = readFileSync(DOC, "utf8");

  it.each(ENUMS.map((e) => [e.block, e] as const))("enum %s is the union, generated", (_name, e) => {
    // The const list and the union are the same set (the list is what the doc orders and describes).
    expect([...listed(e.file, e.list).map((r) => r.code)].sort()).toEqual([...unionMembers(e.file, e.type)].sort());
    expect(blockOf(doc, e.block), `regenerate: UPDATE_GATEWAY_DOC=1 npx vitest run tests/gatewayDoc.test.ts`).toBe(render(e));
  });

  // Codex 283822e K8: the caller's free text (`reason`) never leaves the server.
  it("GET command's `request` row names exactly the public request's closed fields, and no answer documents a reason", () => {
    const fields = propertiesOf(PUBLIC_REQUEST.file, PUBLIC_REQUEST.type);
    expect(fields).toEqual(["submissionId", "method", "pickupDate", "expected"]);
    const row = doc.split("\n").find((l) => l.startsWith("| `request` |"));
    expect(row, "the GET command field table has a `request` row").toBeDefined();
    const named = (/closed fields only: ([^.]*)\./.exec(row!)?.[1] ?? "").match(/`(\w+)`/g)?.map((f) => f.slice(1, -1));
    expect(named).toEqual(fields);
    // `reason` appears only in the POST body and in the sentence saying it is never returned.
    const mentions = doc.split("\n").filter((l) => l.includes("reason"));
    expect(mentions).toEqual(['  "reason": "non-blank text",', row]);
  });

  it("every enum block in the doc is one this test generates", () => {
    const blocks = Array.from(doc.matchAll(/<!-- enum:([a-z-]+) -->/g)).map((m) => m[1]);
    expect(blocks.sort()).toEqual(ENUMS.map((e) => e.block).sort());
  });

  it("describes every gateway route, with its method", () => {
    const routes: string[] = [];
    const dir = join(ROOT, "app/api/returns");
    const visit = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) visit(p);
        else if (name === "route.ts") routes.push(p);
      }
    };
    visit(dir);
    expect(routes.length).toBe(8);
    for (const file of routes) {
      const path = "/" + relative(join(ROOT, "app"), file).replace(/\/route\.ts$/, "").replace(/\[(\w+)\]/g, "{$1}");
      const methods = Array.from(readFileSync(file, "utf8").matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\b/g)).map((m) => m[1]);
      expect(methods.length).toBeGreaterThan(0);
      for (const method of methods) expect(doc, `${method} ${path}`).toContain(`${method} ${path}`);
    }
  });
});
