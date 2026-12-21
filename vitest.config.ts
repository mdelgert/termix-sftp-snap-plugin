import { pluginVitestConfig } from "@termix-ssh/plugin-sdk/vitest-preset";

const config = pluginVitestConfig(import.meta.url);

// The preset runs tests/backend (node) and tests/frontend (jsdom). Pure
// protocol code in src/shared/ is tested from tests/shared/, in node, with
// the same settings as the backend project.
const backend = config.test.projects[0];
config.test.projects.push({
  ...backend,
  test: {
    ...backend.test,
    name: backend.test.name.replace(/:backend$/, ":shared"),
    include: ["tests/shared/**/*.test.ts"],
  },
});

export default config;
