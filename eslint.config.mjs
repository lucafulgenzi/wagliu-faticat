import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", "artifacts/**", "node_modules/**"] },
  { files: ["src/**/*.ts", "test/**/*.ts", "scripts/**/*.ts"], extends: [...tseslint.configs.recommended], rules: { "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }] } },
);
