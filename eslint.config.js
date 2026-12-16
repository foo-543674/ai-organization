// @ts-check
// Lint rules. Not a protected file (docs/remote-acceptance.md "何を保護するか"): which checks run is
// fixed by scripts/checks/, the rules here are guarded by review. Do not loosen them to pass a gate.
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// .agents/rules/development.md "語彙定義義務": vague container words must not be structural names.
const forbiddenWords =
  "(Service|Services|Manager|Managers|Helper|Helpers|Util|Utils|Utility|Utilities|Processor|Processors|Worker|Workers|Engine|Engines)$";
const forbiddenWordMessage =
  "Vague structural word (Service/Manager/Helper/Utility/Processor/Worker/Engine). Name the responsibility as verb + object (.agents/rules/development.md 語彙定義義務).";

const vocabularyRules = [
  { selector: `ClassDeclaration[id.name=/${forbiddenWords}/]`, message: forbiddenWordMessage },
  {
    selector: `TSInterfaceDeclaration[id.name=/${forbiddenWords}/]`,
    message: forbiddenWordMessage,
  },
  {
    selector: `TSTypeAliasDeclaration[id.name=/${forbiddenWords}/]`,
    message: forbiddenWordMessage,
  },
  { selector: `FunctionDeclaration[id.name=/${forbiddenWords}/]`, message: forbiddenWordMessage },
];

// .agents/rules/development.md: failures that callers can predict are values (Result), exceptions are for bugs.
const domainRules = [
  ...vocabularyRules,
  {
    selector: "ThrowStatement",
    message:
      "Do not throw in the domain layer. Return a Result for predictable failures; use unreachable() for bugs.",
  },
];

export default defineConfig(
  { ignores: ["dist/", "coverage/", ".cache/", "node_modules/"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.server.json", "./tsconfig.web.json", "./tsconfig.tools.json"],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "no-restricted-syntax": ["error", ...vocabularyRules],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "prefer-const": "error",
      "no-var": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["src/domain/**/*.ts"],
    ignores: ["src/domain/**/*.test.ts"],
    rules: { "no-restricted-syntax": ["error", ...domainRules] },
  },
  {
    files: ["web/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ["**/*.cjs"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node, sourceType: "commonjs" },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
);
