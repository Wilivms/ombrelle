// pm2 process file for the long-running services (this Mac until Aiven).
//   pm2 start ecosystem.config.cjs [--only keeper]   pm2 ls   pm2 logs keeper
const path = require("node:path");
const node = process.execPath;
const app = (name, cwd, script, extra = {}) => ({
  name,
  cwd: path.join(__dirname, cwd),
  script: node,
  args: script,
  interpreter: "none",
  out_file: path.join(__dirname, cwd, "logs", `${name}.out.log`),
  error_file: path.join(__dirname, cwd, "logs", `${name}.err.log`),
  time: false,
  autorestart: true,
  restart_delay: 10_000,
  max_restarts: 1000,
  env: { NODE_NO_WARNINGS: "1" },
  ...extra,
});
module.exports = {
  apps: [
    app("keeper", "keeper", "src/main.ts"),
    app("indexer", "indexer", "src/main.ts"),
    app("agent", "agent", "src/main.ts"),
    // reference quoter (Python 3.12 venv managed by uv: `cd quoter && uv sync`)
    app("quoter", "quoter", "-m ombrelle_quoter.server", {
      script: path.join(__dirname, "quoter", ".venv", "bin", "python"),
      env: { PYTHONPATH: "src", PYTHONUNBUFFERED: "1" },
    }),
  ],
};
