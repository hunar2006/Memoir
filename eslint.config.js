import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/", "coverage/", "build/", "ui/ask.js"] },
  ...tseslint.configs.recommended,
];
