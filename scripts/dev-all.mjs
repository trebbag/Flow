import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const frontendDir = path.join(rootDir, "docs", "Flow Frontend");

const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const backendHost = process.env.HOST || "127.0.0.1";
const backendPort = Number(process.env.PORT || "4000");
const frontendHost = process.env.FLOW_FRONTEND_HOST || "127.0.0.1";
const frontendPort = Number(process.env.FLOW_FRONTEND_PORT || "5173");
const allowExistingBackend = process.env.FLOW_DEV_ALLOW_EXISTING_BACKEND === "1";
const allowExistingFrontend = process.env.FLOW_DEV_ALLOW_EXISTING_FRONTEND === "1";
const preserveAuthEnv = process.env.FLOW_DEV_PRESERVE_AUTH_ENV === "1";

function start(name, cmd, args, cwd, envOverrides = {}) {
  const child = spawn(cmd, args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      ...envOverrides,
    },
  });

  child.on("error", (error) => {
    console.error(`[dev:all] ${name} failed to start:`, error.message);
  });

  return child;
}

function isPortInUse(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const socket = new net.Socket();

    const finish = (inUse) => {
      socket.destroy();
      resolve(inUse);
    };

    socket.setTimeout(700);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", (error) => {
      const err = error;
      if (err && typeof err === "object" && "code" in err && err.code === "ECONNREFUSED") {
        finish(false);
        return;
      }
      finish(false);
    });

    socket.connect(port, host);
  });
}

function describePortOwner(port) {
  if (process.platform === "win32") {
    return "Use `netstat -ano` to identify the process using this port.";
  }

  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "Unable to resolve port owner with lsof.";
  }
}

function failPortInUse(kind, port, allowFlag) {
  console.error(`[dev:all] ${kind} port ${port} is already in use.`);
  console.error(describePortOwner(port));
  console.error(`[dev:all] Refusing to continue because this can point Flow at the wrong server and leave startup stuck.`);
  console.error(`[dev:all] Stop the process above, choose a different port, or set ${allowFlag}=1 if you intentionally want to reuse it.`);
  process.exit(1);
}

console.log("[dev:all] Starting backend (pnpm dev) and frontend (npm run dev)...");
console.log(`[dev:all] Backend cwd: ${rootDir}`);
console.log(`[dev:all] Frontend cwd: ${frontendDir}`);
console.log(`[dev:all] Backend target: http://${backendHost}:${backendPort}`);
console.log(`[dev:all] Frontend target: http://${frontendHost}:${frontendPort}`);

const backendAlreadyRunning = await isPortInUse(backendPort, backendHost);
if (backendAlreadyRunning && !allowExistingBackend) {
  failPortInUse("Backend", backendPort, "FLOW_DEV_ALLOW_EXISTING_BACKEND");
}

if (backendAlreadyRunning) {
  console.log(`[dev:all] Reusing existing backend on ${backendHost}:${backendPort} because FLOW_DEV_ALLOW_EXISTING_BACKEND=1.`);
}

const frontendAlreadyRunning = await isPortInUse(frontendPort, frontendHost);
if (frontendAlreadyRunning && !allowExistingFrontend) {
  failPortInUse("Frontend", frontendPort, "FLOW_DEV_ALLOW_EXISTING_FRONTEND");
}

if (frontendAlreadyRunning) {
  console.log(`[dev:all] Frontend port ${frontendPort} is already occupied and FLOW_DEV_ALLOW_EXISTING_FRONTEND=1; no new frontend will be started.`);
}

const corsOrigins = [
  `http://${frontendHost}:${frontendPort}`,
  `http://localhost:${frontendPort}`,
  `http://127.0.0.1:${frontendPort}`,
]
  .filter((origin, index, origins) => origins.indexOf(origin) === index)
  .join(",");

const backendEnv = {
  PORT: String(backendPort),
  HOST: backendHost,
  CORS_ORIGINS: process.env.CORS_ORIGINS || corsOrigins,
  ...(preserveAuthEnv
    ? {}
    : {
        AUTH_MODE: "hybrid",
        AUTH_ALLOW_DEV_HEADERS: "true",
        AUTH_ALLOW_IMPLICIT_ADMIN: "true",
        ENTRA_STRICT_MODE: "false",
      }),
};

const frontendEnv = {
  VITE_API_BASE_URL: process.env.VITE_API_BASE_URL || `http://${backendHost}:${backendPort}`,
  VITE_ENABLE_DEV_HEADERS: process.env.VITE_ENABLE_DEV_HEADERS || "true",
  VITE_ENABLE_DEV_HEADER_LOGIN: process.env.VITE_ENABLE_DEV_HEADER_LOGIN || "true",
  VITE_DEFAULT_AUTH_MODE: process.env.VITE_DEFAULT_AUTH_MODE || "dev_header",
};

const backend = backendAlreadyRunning ? null : start("backend", pnpmCmd, ["dev"], rootDir, backendEnv);
const frontend = frontendAlreadyRunning
  ? null
  : start(
      "frontend",
      npmCmd,
      ["run", "dev", "--", "--host", frontendHost, "--port", String(frontendPort), "--strictPort"],
      frontendDir,
      frontendEnv
    );

let shuttingDown = false;

function stopChild(child, signal = "SIGTERM") {
  if (!child || child.exitCode !== null) return;
  child.kill(signal);
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  stopChild(backend, "SIGTERM");
  stopChild(frontend, "SIGTERM");

  setTimeout(() => {
    stopChild(backend, "SIGKILL");
    stopChild(frontend, "SIGKILL");
  }, 1500).unref();

  process.exit(exitCode);
}

if (backend) {
  backend.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`[dev:all] backend exited (${signal || code || 0}). Stopping frontend.`);
    shutdown(typeof code === "number" ? code : 1);
  });
}

if (frontend) {
  frontend.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`[dev:all] frontend exited (${signal || code || 0}). Stopping backend.`);
    shutdown(typeof code === "number" ? code : 1);
  });
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
