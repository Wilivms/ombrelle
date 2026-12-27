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
const maker = (name, id) =>
  app(name, "quoter", "-m ombrelle_quoter.server", {
    script: path.join(__dirname, "quoter", ".venv", "bin", "python"),
    env: { PYTHONPATH: "src", PYTHONUNBUFFERED: "1", MAKER_ID: id },
  });
module.exports = {
  apps: [
    app("keeper", "keeper", "src/main.ts"),
    app("indexer", "indexer", "src/main.ts"),
    app("agent", "agent", "src/main.ts"),
    app("gateway", "gateway", "src/main.ts"),
    // makers (Python 3.12 venv managed by uv: `cd quoter && uv sync`), one
    // process per entry of deployments/makers.json; all operated by us on testnet
    maker("quoter", "reference"), // the reference maker, hedged on Noether
    maker("quoter-mistral", "mistral"),
    maker("quoter-sirocco", "sirocco"),
  ],
};
