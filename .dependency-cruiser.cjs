// Architecture tests (dependency direction). Not a protected file (docs/remote-acceptance.md
// "何を保護するか"): scripts/checks/push.sh fixes that this runs, the rules here are guarded by
// review. Do not loosen them to pass a gate.
// Layer definitions are in docs/design/architecture.md.
// Tests may wire layers together (integration tests), so layer rules apply to non-test code.
const TEST_FILE = "\\.test\\.tsx?$";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Circular dependencies make layers impossible to reason about.",
      from: {},
      to: { circular: true },
    },
    {
      name: "domain-is-pure",
      severity: "error",
      comment:
        "domain holds logic that exists without the app. It depends on nothing but itself (no node builtins, no npm packages, no other layers).",
      from: { path: "^src/domain/", pathNot: TEST_FILE },
      to: {
        pathNot: "^src/domain/",
      },
    },
    {
      name: "application-depends-on-domain-only",
      severity: "error",
      comment:
        "application owns use cases and ports. It must not reach infrastructure, interfaces, node builtins or npm packages; adapters implement its ports.",
      from: { path: "^src/application/", pathNot: TEST_FILE },
      to: {
        pathNot: "^src/(application|domain)/",
      },
    },
    {
      name: "interfaces-do-not-touch-infrastructure",
      severity: "error",
      comment:
        "Protocol boundaries call use cases through application ports. Only the composition root (src/main.ts) wires infrastructure.",
      from: { path: "^src/interfaces/", pathNot: TEST_FILE },
      to: { path: "^src/infrastructure/" },
    },
    {
      name: "infrastructure-does-not-touch-interfaces",
      severity: "error",
      comment: "Adapters to the outside world must not depend on protocol boundaries.",
      from: { path: "^src/infrastructure/", pathNot: TEST_FILE },
      to: { path: "^src/(interfaces|contract)/" },
    },
    {
      name: "contract-is-shared-shape-only",
      severity: "error",
      comment:
        "src/contract is the HTTP contract shared by server and web. It may depend on zod only.",
      from: { path: "^src/contract/", pathNot: TEST_FILE },
      to: {
        pathNot: ["^src/contract/", "node_modules/zod/"],
      },
    },
    {
      name: "web-talks-through-contract",
      severity: "error",
      comment:
        "The React app knows the server only through src/contract (HTTP shapes). It must not import server layers.",
      from: { path: "^web/" },
      to: { path: "^src/", pathNot: "^src/contract/" },
    },
    {
      name: "server-does-not-import-web",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^web/" },
    },
    {
      name: "sqlite-only-in-infrastructure",
      severity: "error",
      comment: "Isolation strategy C: persistence technology stays in infrastructure.",
      from: { pathNot: "^src/infrastructure/" },
      to: { path: "^(node:sqlite|sqlite)$", dependencyTypes: ["core"] },
    },
    {
      name: "child-process-only-in-infrastructure",
      severity: "error",
      comment: "Agent CLIs are spawned only by agent adapters in infrastructure.",
      from: { pathNot: "^src/infrastructure/" },
      to: { path: "^(node:)?child_process$", dependencyTypes: ["core"] },
    },
    {
      name: "yaml-only-in-code-infrastructure",
      severity: "error",
      comment:
        "Isolation strategy B: the yaml parser reads workflow jobs in src/infrastructure/code only (ADR 0007 decision 8).",
      from: { path: "^(src|web)/", pathNot: "^src/infrastructure/code/" },
      to: { path: "node_modules/yaml/" },
    },
    {
      name: "no-vague-structural-names",
      severity: "error",
      comment:
        ".agents/rules/development.md 語彙定義義務: file and directory names must not use Service/Manager/Helper/Utility/Processor/Worker/Engine.",
      from: {},
      to: {
        path: "(service|manager|helper|util|utility|utilities|processor|worker|engine)s?([./-]|$)",
        pathNot: "node_modules",
      },
    },
    {
      name: "no-orphans",
      severity: "error",
      comment: "Unreferenced modules are dead code or a missing wiring.",
      from: {
        orphan: true,
        pathNot: [
          "\\.d\\.ts$",
          "\\.test\\.tsx?$",
          "(^|/)tsconfig[^/]*\\.json$",
          "^src/main\\.ts$",
          "^web/main\\.tsx$",
          "\\.config\\.(ts|js|cjs)$",
        ],
      },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "^(dist|coverage|\\.cache)/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.server.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".tsx", ".js", ".json"],
    },
    moduleSystems: ["es6", "cjs"],
  },
};
