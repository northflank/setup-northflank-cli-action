import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { EOL } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const CLI_PACKAGE = "@northflank/cli";
const CLI_VERSION_PATTERN = /^[0-9A-Za-z.+-]+$/;
const IS_WINDOWS = process.platform === "win32";

const TOKEN_EXCHANGE_GRANT_TYPE =
  "urn:ietf:params:oauth:grant-type:token-exchange";
const SUBJECT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
const WORKLOAD_IDENTITY_PATTERN = /^[0-9a-f]{24}$/;
// The GitHub Actions claims a workload identity can set conditions on.
const CONDITION_CLAIMS = [
  "repository_owner_id",
  "repository_id",
  "ref",
  "environment",
];

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
const REQUEST_TIMEOUT_MS = 15000;

class ActionError extends Error {}

const getInput = (name) =>
  (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();

const issueCommand = (command, value) => {
  const escaped = value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
  process.stdout.write(`::${command}::${escaped}${EOL}`);
};

const mask = (value) => issueCommand("add-mask", value);

// A random delimiter stops a value from ending its entry and setting another variable.
const appendFileCommand = (fileVariable, name, value) => {
  const delimiter = `ghadelimiter_${randomUUID()}`;
  appendFileSync(
    process.env[fileVariable],
    `${name}<<${delimiter}${EOL}${value}${EOL}${delimiter}${EOL}`,
  );
};

const setOutput = (name, value) =>
  appendFileCommand("GITHUB_OUTPUT", name, value);
const exportVariable = (name, value) =>
  appendFileCommand("GITHUB_ENV", name, value);
const addPath = (directory) =>
  appendFileSync(process.env.GITHUB_PATH, `${directory}${EOL}`);

// The exchange accepts only the API host without a trailing slash as the token audience.
const readApiHost = () => {
  const apiHost = getInput("api-host").replace(/\/+$/, "");
  if (!URL.canParse(apiHost) || new URL(apiHost).protocol !== "https:") {
    throw new ActionError(`api-host must be an https URL, got "${apiHost}"`);
  }

  return apiHost;
};

const readWorkloadIdentity = () => {
  const identityId = getInput("workload-identity");
  if (identityId && !WORKLOAD_IDENTITY_PATTERN.test(identityId)) {
    throw new ActionError(
      "workload-identity must be a Northflank workload identity ID",
    );
  }

  return identityId;
};

// The version reaches a shell on Windows, so only version and tag characters are allowed.
const readCliVersion = () => {
  const version = getInput("version") || "latest";
  if (!CLI_VERSION_PATTERN.test(version)) {
    throw new ActionError(
      `version must be a CLI version or tag, got "${version}"`,
    );
  }

  return version;
};

const isRetryableStatus = (status) => status === 429 || status >= 500;

const fetchWithRetry = async (url, init) => {
  for (let attempt = 1; ; attempt += 1) {
    const isLastAttempt = attempt === MAX_ATTEMPTS;
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (isLastAttempt || !isRetryableStatus(response.status)) return response;
    } catch (error) {
      if (isLastAttempt) throw error;
    }

    await sleep(RETRY_DELAY_MS * attempt);
  }
};

const requestGitHubIdToken = async (audience) => {
  const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new ActionError(
      'GitHub did not provide an OIDC token. Add "id-token: write" to the job permissions. ' +
        "Workflows run for pull requests from forks cannot get one.",
    );
  }

  const url = new URL(requestUrl);
  url.searchParams.set("audience", audience);
  const response = await fetchWithRetry(url, {
    headers: { Authorization: `Bearer ${requestToken}` },
  });
  if (!response.ok) {
    throw new ActionError(
      `GitHub OIDC token request failed with HTTP ${response.status}`,
    );
  }

  const { value } = await response.json();
  if (typeof value !== "string" || !value) {
    throw new ActionError("GitHub returned no OIDC token");
  }
  mask(value);

  return value;
};

// Northflank gives the same answer for every rejected token, so show what the conditions see.
const describeConditionClaims = (idToken) => {
  try {
    const claims = JSON.parse(
      Buffer.from(idToken.split(".")[1], "base64url").toString(),
    );

    return CONDITION_CLAIMS.filter((claim) => claims[claim] !== undefined)
      .map((claim) => `${claim}=${claims[claim]}`)
      .join(", ");
  } catch {
    return "";
  }
};

const describeExchangeFailure = (status, body, idToken) => {
  const reason =
    [body.error, body.error_description].filter(Boolean).join(": ") ||
    `HTTP ${status}`;
  if (body.error !== "invalid_request") {
    return `Northflank token exchange failed: ${reason}`;
  }

  const claims = describeConditionClaims(idToken);

  return (
    `Northflank rejected the token exchange: ${reason}. ` +
    "Check the workload identity ID, and that its conditions match this workflow" +
    (claims ? `: ${claims}` : ".")
  );
};

const exchangeToken = async ({ apiHost, identityId, idToken }) => {
  const response = await fetchWithRetry(`${apiHost}/oauth/token`, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      subject_token_type: SUBJECT_TOKEN_TYPE,
      subject_token: idToken,
      workload_identity: identityId,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ActionError(
      describeExchangeFailure(response.status, body, idToken),
    );
  }

  const { access_token: token, expires_in: expiresIn } = body;
  if (typeof token !== "string" || !token) {
    throw new ActionError("Northflank returned no access token");
  }
  mask(token);

  return { token, expiresIn };
};

const logIn = async ({ apiHost, identityId }) => {
  const idToken = await requestGitHubIdToken(apiHost);
  const { token, expiresIn } = await exchangeToken({
    apiHost,
    identityId,
    idToken,
  });

  setOutput("token", token);
  setOutput("expires-in", String(expiresIn ?? ""));
  exportVariable("NF_API_TOKEN", token);
  exportVariable("NF_API_HOST", apiHost);

  console.log(
    `Logged in to Northflank. The token expires in ${expiresIn} seconds.`,
  );
};

// npm is a .cmd script on Windows, which Node only runs through a shell.
const runNpm = (args) => {
  const result = IS_WINDOWS
    ? spawnSync(`npm ${args.map((arg) => `"${arg}"`).join(" ")}`, {
        stdio: "inherit",
        shell: true,
      })
    : spawnSync("npm", args, { stdio: "inherit" });
  if (result.error?.code === "ENOENT") {
    throw new ActionError(
      "npm was not found. Add actions/setup-node before this step.",
    );
  }

  return result.status === 0;
};

// npm puts global packages under lib/ and executables under bin/, except on Windows.
const installCli = (version) => {
  const prefix = join(process.env.RUNNER_TEMP, "northflank-cli");
  const installed = runNpm([
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    "--loglevel=error",
    `${CLI_PACKAGE}@${version}`,
  ]);
  if (!installed) {
    throw new ActionError(`Installing ${CLI_PACKAGE}@${version} failed`);
  }

  const packageDirectory = IS_WINDOWS
    ? join(prefix, "node_modules", CLI_PACKAGE)
    : join(prefix, "lib", "node_modules", CLI_PACKAGE);
  const { version: installedVersion } = JSON.parse(
    readFileSync(join(packageDirectory, "package.json"), "utf8"),
  );
  addPath(IS_WINDOWS ? prefix : join(prefix, "bin"));
  // Each runner starts without CLI config, so the daily update check would run on every command.
  exportVariable("NF_NO_UPDATE_CHECK", "1");

  console.log(`Installed Northflank CLI ${installedVersion}.`);
};

const run = async () => {
  const apiHost = readApiHost();
  const identityId = readWorkloadIdentity();
  const cliVersion = readCliVersion();

  if (identityId) {
    await logIn({ apiHost, identityId });
  } else {
    console.log("No workload-identity given, so the CLI is not logged in.");
  }

  installCli(cliVersion);
};

run().catch((error) => {
  const message =
    error instanceof ActionError
      ? error.message
      : `Unexpected error: ${error?.cause?.message ?? error?.message ?? error}`;
  issueCommand("error", message);
  process.exitCode = 1;
});
