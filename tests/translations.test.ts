import fs from "fs";
import path from "path";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import fr from "../services/fr";
import { PaymentStatuses } from "../models/payments";
import { Statuses } from "../models/shared";

/**
 * French is complete when every sentence marked with `tr()` or `msg()` has an entry, and nothing the server
 * answers with is written outside them.
 */
const root = path.join(__dirname, "..");
const sources = ["app.ts", ...["routes", "services", "middleware", "controllers", "models"].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((f) => path.join(dir, String(f))))]
  .filter((f) => f.endsWith(".ts") && f !== path.join("services", "fr.ts"));

/** Looked up by a stored value rather than written out where it is translated. */
const BY_VALUE = new Set<string>([...Object.values(Statuses), ...Object.values(PaymentStatuses), "MTN MoMo", "Lumicash"]);

const used = new Map<string, string>();
const outside: string[] = [];

const textOf = (node: ts.Node | undefined) => (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null);
const written = (node: ts.Node) => textOf(node) !== null || ts.isTemplateExpression(node);

for (const file of sources) {
  const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
  const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      const first = node.arguments[0];
      if (name === "tr" || name === "msg") {
        const text = textOf(first);
        if (text !== null) used.set(text, where(node));
        else if (first && ts.isTemplateExpression(first)) outside.push(`${where(node)} builds a sentence inside ${name}()`);
      }
      // These put what they are given straight into an answer.
      if ((name === "badRequest" && written(first)) || (name === "refuse" && node.arguments.some(written))) outside.push(`${where(node)} ${node.getText()}`);
    }
    // { errorMessage: "…" }, { error: "…" }, { problem: "…" }
    if (ts.isPropertyAssignment(node) && /^(errorMessage|problem)$/.test(node.name.getText()) && written(node.initializer)) outside.push(`${where(node)} ${node.getText()}`);
    if (ts.isPropertyAssignment(node) && node.name.getText() === "error" && written(node.initializer) && /^[`"'][A-Z"]/.test(node.initializer.getText())) outside.push(`${where(node)} ${node.getText()}`);
    // row.error = "…"
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && /\.error$/.test(node.left.getText()) && written(node.right)) outside.push(`${where(node)} ${node.getText()}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

describe("French on the server", () => {
  it("has every sentence the code marks", () => {
    expect(used.size).toBeGreaterThan(150);
    expect([...used].filter(([text]) => !(text in fr)).map(([text, at]) => `${at} ${JSON.stringify(text)}`)).toEqual([]);
  });

  it("keeps every placeholder", () => {
    expect(Object.entries(fr).filter(([english, french]) => holes(english) !== holes(french)).map(([english]) => english)).toEqual([]);
  });

  it("holds nothing the code no longer says", () => {
    expect(Object.keys(fr).filter((text) => !used.has(text) && !BY_VALUE.has(text))).toEqual([]);
  });

  it("is where every answer's sentence comes from", () => {
    expect(outside).toEqual([]);
  });
});
