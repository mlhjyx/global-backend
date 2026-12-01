import path from "node:path";
import ts from "typescript";
import { GraphBuilder } from "../graph";
import { SourceLocationV1 } from "../schema";
import { readUtf8, relativePath, walkFiles } from "../utils";

function location(
  source: ts.SourceFile,
  relative: string,
  node: ts.Node,
): SourceLocationV1 {
  const point = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { path: relative, line: point.line + 1, column: point.character + 1 };
}

function nameOf(node: ts.ObjectLiteralElementLike): string | undefined {
  if (!("name" in node) || !node.name) return undefined;
  if (
    ts.isIdentifier(node.name) ||
    ts.isStringLiteral(node.name) ||
    ts.isNumericLiteral(node.name)
  ) {
    return node.name.text;
  }
  return undefined;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (true) {
    if (
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (
      ts.isCallExpression(current) &&
      current.arguments.length === 1 &&
      current.expression.getText().endsWith("Object.freeze")
    ) {
      current = current.arguments[0];
      continue;
    }
    return current;
  }
}

function objectOf(
  expression: ts.Expression | undefined,
): ts.ObjectLiteralExpression | undefined {
  if (!expression) return undefined;
  const value = unwrap(expression);
  return ts.isObjectLiteralExpression(value) ? value : undefined;
}

function property(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment | undefined {
  return object.properties.find(
    (candidate): candidate is ts.PropertyAssignment =>
      ts.isPropertyAssignment(candidate) && nameOf(candidate) === name,
  );
}

function stringValue(
  expression: ts.Expression | undefined,
): string | undefined {
  if (!expression) return undefined;
  const value = unwrap(expression);
  return ts.isStringLiteralLike(value) ? value.text : undefined;
}

function stringArray(expression: ts.Expression | undefined): string[] {
  if (!expression) return [];
  const value = unwrap(expression);
  if (!ts.isArrayLiteralExpression(value)) return [];
  return value.elements
    .map((element) => stringValue(element))
    .filter((item): item is string => Boolean(item));
}

export async function extractAiAndTools(
  builder: GraphBuilder,
  repositoryRoot: string,
): Promise<void> {
  const brokerPath = path.join(
    repositoryRoot,
    "apps",
    "api",
    "src",
    "tools",
    "tool-broker.ts",
  );
  const brokerRelative = relativePath(repositoryRoot, brokerPath);
  const brokerText = await readUtf8(brokerPath);
  const brokerSourcePolicyProven =
    /checkSourcePolicy\s*\(/.test(brokerText) &&
    /mode\s*===\s*['"]required['"]/.test(brokerText) &&
    /policy_unavailable|unregistered/.test(brokerText);
  const brokerBudgetProven =
    /\.reserve\s*\(/.test(brokerText) && /\.settle\s*\(/.test(brokerText);
  const brokerAllowlistProven =
    /allowedTools/.test(brokerText) &&
    /\.includes\s*\(\s*toolId\s*\)/.test(brokerText);
  const broker = builder.addNode({
    id: "service:tool-broker",
    kind: "service",
    label: "ToolBroker",
    attributes: {
      subtype: "execution-gateway",
      sourcePolicy: brokerSourcePolicyProven
        ? "PROVEN_STATIC_FAIL_CLOSED_BRANCH"
        : "UNKNOWN",
      budget: brokerBudgetProven ? "PROVEN_STATIC_RESERVE_SETTLE" : "UNKNOWN",
      allowedTools: brokerAllowlistProven
        ? "PROVEN_STATIC_ALLOWLIST_CHECK"
        : "UNKNOWN",
      confidence:
        brokerSourcePolicyProven && brokerBudgetProven && brokerAllowlistProven
          ? "PROVEN_STATIC_BRANCH"
          : "UNKNOWN",
      requiresRuntimeEvidence: true,
    },
    location: {
      path: brokerRelative,
      line: 1,
    },
  });
  const toolFiles = await walkFiles(
    path.join(repositoryRoot, "apps", "api", "src", "tools"),
    (relative) => relative.endsWith(".ts") && !relative.endsWith(".spec.ts"),
  );
  for (const absolute of toolFiles) {
    const relative = relativePath(repositoryRoot, absolute);
    const text = await readUtf8(absolute);
    const source = ts.createSourceFile(
      absolute,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const definition = objectOf(declaration.initializer);
        if (!definition) continue;
        const toolId = stringValue(property(definition, "id")?.initializer);
        if (!toolId) continue;
        const compliance = objectOf(
          property(definition, "compliance")?.initializer,
        );
        const cost = objectOf(property(definition, "cost")?.initializer);
        const toolLocation = location(source, relative, declaration);
        const tool = builder.addNode({
          id: `service:tool:${toolId}`,
          kind: "service",
          label: toolId,
          attributes: {
            subtype: "tool",
            sourcePolicy: compliance
              ? (stringValue(
                  property(compliance, "sourcePolicy")?.initializer,
                ) ?? null)
              : null,
            policyDomain: compliance
              ? (stringValue(
                  property(compliance, "policyDomain")?.initializer,
                ) ?? null)
              : null,
            personalData: compliance
              ? property(compliance, "personalData")?.initializer.kind ===
                ts.SyntaxKind.TrueKeyword
              : false,
            allowedPurpose: compliance
              ? stringArray(property(compliance, "allowedPurpose")?.initializer)
              : [],
            risk: compliance
              ? (stringValue(property(compliance, "risk")?.initializer) ?? null)
              : null,
            external: cost
              ? property(cost, "external")?.initializer.kind ===
                ts.SyntaxKind.TrueKeyword
              : false,
          },
          location: toolLocation,
        });
        builder.addEdge({
          kind: "registers",
          from: broker,
          to: tool,
          location: toolLocation,
        });
      }
    }
  }
}
