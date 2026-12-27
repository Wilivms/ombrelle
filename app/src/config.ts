import accounts from "../../deployments/testnet-agent.json";
import custodian from "../../deployments/testnet-custodian.json";
import deployment from "../../deployments/testnet.json";

/** Contract ids come from the repo's own deployment files: a redeploy needs no change here. */
export const CONTRACTS = {
  market: deployment.market,
  oracleGuard: deployment.oracle_guard,
  marketLimits: deployment.policy_market_limits,
  transferTo: deployment.policy_transfer_to,
  loanGuard: deployment.policy_loan_guard,
  loanPool: deployment.loan_pool,
  loanOracle: deployment.loan_oracle,
  mldsaVerifier: deployment.mldsa_verifier,
  usdc: deployment.usdc,
  xlm: deployment.xlm,
};
export const DEMO_ACCOUNT = accounts.smart_account;
export const CUSTODIAN_ACCOUNT = custodian.smart_account;

export const GATEWAY = import.meta.env?.VITE_GATEWAY_URL ?? "https://merry-measured-bulldog.eur-1.aiven.app";
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const PASSPHRASE = "Test SDF Network ; September 2015";
const EXPLORER = "https://stellar.expert/explorer/testnet";
export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;
export const contractUrl = (id: string) => `${EXPLORER}/${id.startsWith("G") ? "account" : "contract"}/${id}`;
export const REPO = "https://github.com/Wilivms/ombrelle";

/** OpenZeppelin smart account build and verifiers the Smart Account Kit deploys on testnet (same as shared/src/smartaccount.ts). */
export const SMART_ACCOUNT = {
  wasmHash: "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1",
  webauthnVerifier: "CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F",
  ed25519Verifier: "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4",
};
