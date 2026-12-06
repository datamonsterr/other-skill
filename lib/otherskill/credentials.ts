import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { realPath, type ProviderType } from "./config";

const schema = z
  .object({
    openrouter: z.string().min(1).optional(),
    typesafe: z.string().min(1).optional(),
    cloudflare: z.string().min(1).optional(),
  })
  .strict()
  .refine(
    (data) => Boolean(data.openrouter || data.typesafe || data.cloudflare),
    "invalid private credential file",
  );

export type CredentialFileData = z.infer<typeof schema>;

export interface ProviderCredentials {
  openrouter?: string;
  typesafe?: string;
  cloudflare?: string;
}

export type ProviderCredentialSource =
  | "env"
  | "credentials_file"
  | "typesafe_env"
  | "wrangler_oauth"
  | "unavailable";

export function credentialPath(home: string): string {
  return path.join(home, ".config/otherskill/credentials.json");
}

function privatePath(file: string): void {
  if (realPath(file) !== path.resolve(file))
    throw new Error("credential path must not contain symlinks");
}

function readCredentialFile(home: string): CredentialFileData | undefined {
  const file = credentialPath(home);
  if (!fs.existsSync(file)) return undefined;
  privatePath(file);
  if (process.platform !== "win32" && (fs.statSync(file).mode & 0o077) !== 0)
    throw new Error("credential file must have mode 0600");
  const parsed = schema.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error("invalid private credential file");
  return parsed.data;
}

function readTypesafeEnvFile(home: string): string | undefined {
  const file = path.join(home, ".config/typesafe/typesafe.env");
  if (!fs.existsSync(file)) return undefined;
  privatePath(file);
  const content = fs.readFileSync(file, "utf8");
  const match = content.match(
    /^\s*(?:export\s+)?TYPESAFE_API_KEY\s*=\s*(.+?)\s*$/m,
  );
  if (!match?.[1]) return undefined;
  const value = match[1].trim().replace(/^["']|["']$/g, "");
  return value.length > 0 ? value : undefined;
}

function readWranglerOAuthToken(home: string): string | undefined {
  const file = path.join(home, ".config/.wrangler/config/default.toml");
  if (!fs.existsSync(file)) return undefined;
  privatePath(file);
  const content = fs.readFileSync(file, "utf8");
  const tokenMatch = content.match(/^\s*oauth_token\s*=\s*"([^"]+)"\s*$/m);
  if (!tokenMatch?.[1]) return undefined;
  const expMatch = content.match(/^\s*expiration_time\s*=\s*"([^"]+)"\s*$/m);
  if (expMatch?.[1]) {
    const expMs = Date.parse(expMatch[1]);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return undefined;
    }
  }
  return tokenMatch[1];
}

export function readKey(home: string): string | undefined {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  return readCredentialFile(home)?.openrouter;
}

export function readTypesafeKey(home: string): string | undefined {
  if (process.env.TYPESAFE_API_KEY) return process.env.TYPESAFE_API_KEY;
  const fromCreds = readCredentialFile(home)?.typesafe;
  if (fromCreds) return fromCreds;
  return readTypesafeEnvFile(home);
}

export function readCloudflareToken(home: string): string | undefined {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  if (process.env.CF_API_TOKEN) return process.env.CF_API_TOKEN;
  const fromCreds = readCredentialFile(home)?.cloudflare;
  if (fromCreds) return fromCreds;
  return readWranglerOAuthToken(home);
}

export function readProviderCredentials(home: string): ProviderCredentials {
  return {
    openrouter: readKey(home),
    typesafe: readTypesafeKey(home),
    cloudflare: readCloudflareToken(home),
  };
}

export function keySource(
  home: string,
): "env" | "credentials_file" | "unavailable" {
  if (process.env.OPENROUTER_API_KEY) return "env";
  return readKey(home) ? "credentials_file" : "unavailable";
}

export function providerKeySource(
  home: string,
  provider: ProviderType,
): ProviderCredentialSource {
  if (provider === "openrouter") {
    return keySource(home);
  }
  if (provider === "typesafe") {
    if (process.env.TYPESAFE_API_KEY) return "env";
    if (readCredentialFile(home)?.typesafe) return "credentials_file";
    if (readTypesafeEnvFile(home)) return "typesafe_env";
    return "unavailable";
  }
  if (process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN) {
    return "env";
  }
  if (readCredentialFile(home)?.cloudflare) return "credentials_file";
  if (readWranglerOAuthToken(home)) return "wrangler_oauth";
  return "unavailable";
}

export function saveProviderKey(
  home: string,
  provider: ProviderType,
  key: string,
  dryRun = false,
): void {
  if (!key.trim() || /[\r\n\0]/.test(key))
    throw new Error("invalid credential input");
  const file = credentialPath(home);
  privatePath(file);
  let existing: CredentialFileData = {};
  if (fs.existsSync(file)) {
    existing = schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  }
  const next: CredentialFileData = { ...existing, [provider]: key };
  schema.parse(next);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(next), {
      mode: 0o600,
    });
    fs.chmodSync(file, 0o600);
  }
}

export function saveKey(home: string, key: string, dryRun = false): void {
  saveProviderKey(home, "openrouter", key, dryRun);
}
