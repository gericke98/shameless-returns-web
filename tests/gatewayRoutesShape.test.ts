import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

// Change-method C6: every gateway route is `force-dynamic` (an answer is read
// or decided NOW — never cached or prerendered at build), and its module scope
// only declares: imports, that one export, and functions. Nothing runs, reads
// or writes when the module loads (`next build` loads it); all work starts in
// a handler, after the gateway's credential check.

const ROOT = resolve(__dirname, "..");
const DIR = join(ROOT, "app/api/returns");

function routes(d = DIR): string[] {
  return readdirSync(d).flatMap((name) => {
    const p = join(d, name);
    if (statSync(p).isDirectory()) return routes(p);
    return name === "route.ts" ? [p] : [];
  });
}

const HANDLERS = new Set(["GET", "POST"]);

describe("gateway routes (app/api/returns/**/route.ts)", () => {
  const files = routes();

  it("there are the eight", () => {
    expect(files.map((f) => relative(ROOT, f)).sort()).toEqual([
      "app/api/returns/[submissionId]/change-method/preview/route.ts",
      "app/api/returns/[submissionId]/change-method/route.ts",
      "app/api/returns/collection-requests/[requestId]/confirm/route.ts",
      "app/api/returns/collection-requests/confirmations/[confirmationId]/fence/route.ts",
      "app/api/returns/collection-requests/confirmations/[confirmationId]/route.ts",
      "app/api/returns/commands/[commandId]/fence/route.ts",
      "app/api/returns/commands/[commandId]/route.ts",
      "app/api/returns/route.ts",
    ]);
  });

  it.each(files.map((f) => [relative(ROOT, f), f]))("%s: force-dynamic; module scope declares only", (_name, file) => {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const problems: string[] = [];
    let dynamic: string | null = null;
    let handlers = 0;
    for (const s of source.statements) {
      const line = source.getLineAndCharacterOfPosition(s.getStart()).line + 1;
      if (ts.isImportDeclaration(s)) continue;
      if (ts.isFunctionDeclaration(s)) {
        // Exported functions are the HTTP handlers; anything else stays private to the file.
        const exported = s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (exported && !HANDLERS.has(s.name?.text ?? "")) problems.push(`${line}: exports ${s.name?.text}`);
        if (exported) handlers += 1;
        continue;
      }
      if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const && s.declarationList.declarations.length === 1) {
        const d = s.declarationList.declarations[0];
        if (ts.isIdentifier(d.name) && d.name.text === "dynamic" && d.initializer && ts.isStringLiteral(d.initializer)) {
          dynamic = d.initializer.text;
          continue;
        }
      }
      problems.push(`${line}: ${s.getText().slice(0, 60)}`);
    }
    expect(problems).toEqual([]);
    expect(dynamic).toBe("force-dynamic");
    expect(handlers).toBeGreaterThan(0);
  });

  it("each handler checks the gateway credential first", () => {
    for (const file of files) {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      for (const s of source.statements) {
        if (!ts.isFunctionDeclaration(s) || !HANDLERS.has(s.name?.text ?? "") || !s.body) continue;
        const [first, second] = s.body.statements;
        expect(first?.getText(), relative(ROOT, file)).toBe("const refused = gatewayRefusal(req);");
        expect(second?.getText(), relative(ROOT, file)).toBe("if (refused) return refused;");
      }
    }
  });
});
