import type { HarkApi } from "./api.ts";
import type {
  AdminConfig,
  AdminStatus,
  DeviceInfo,
  DoctorResult,
  PairingCodeResult,
  RemoteStatus,
} from "./wire.ts";

/** The desktop app's admin routes (`/v1/admin/*`), answered only to the app's own window. */
export class HarkAdmin {
  private readonly api: HarkApi;

  constructor(api: HarkApi) {
    this.api = api;
  }

  status(): Promise<AdminStatus> {
    return this.api.request("GET", "/v1/admin/status");
  }

  signIn(request: {
    access: string;
    target?: string;
    code?: string;
  }): Promise<{ access: string; expiresAt: string }> {
    return this.api.request("POST", "/v1/admin/t3/sign-in", request);
  }

  async wslDistros(): Promise<Array<{ name: string; isDefault: boolean }>> {
    return (
      await this.api.request<{ distros: Array<{ name: string; isDefault: boolean }> }>(
        "GET",
        "/v1/admin/t3/wsl-distros",
      )
    ).distros;
  }

  signOut(): Promise<void> {
    return this.api.request("POST", "/v1/admin/t3/sign-out", {});
  }

  setOpenAIKey(key: string, force = false): Promise<{ hint: string }> {
    return this.api.request("PUT", "/v1/admin/openai-key", { key, ...(force ? { force } : {}) });
  }

  removeOpenAIKey(): Promise<void> {
    return this.api.request("DELETE", "/v1/admin/openai-key");
  }

  adoptCliCopy(): Promise<void> {
    return this.api.request("POST", "/v1/admin/credentials/adopt", {});
  }

  clearCliCopy(): Promise<void> {
    return this.api.request("DELETE", "/v1/admin/credentials/cli-copy");
  }

  createPairingCode(): Promise<PairingCodeResult> {
    return this.api.request("POST", "/v1/admin/pairing-codes", {});
  }

  async devices(): Promise<DeviceInfo[]> {
    return (await this.api.request<{ devices: DeviceInfo[] }>("GET", "/v1/admin/devices")).devices;
  }

  revokeDevice(id: string): Promise<void> {
    return this.api.request("DELETE", `/v1/admin/devices/${encodeURIComponent(id)}`);
  }

  config(): Promise<AdminConfig> {
    return this.api.request("GET", "/v1/admin/config");
  }

  updateConfig(patch: Partial<AdminConfig>): Promise<AdminConfig> {
    return this.api.request("PATCH", "/v1/admin/config", patch);
  }

  retryListen(): Promise<AdminStatus["listen"]> {
    return this.api.request("POST", "/v1/admin/listen/retry", {});
  }

  remote(): Promise<RemoteStatus> {
    return this.api.request("GET", "/v1/admin/remote");
  }

  enableTailscale(): Promise<RemoteStatus> {
    return this.api.request("POST", "/v1/admin/remote/tailscale", {});
  }

  disableTailscale(): Promise<RemoteStatus> {
    return this.api.request("DELETE", "/v1/admin/remote/tailscale");
  }

  doctor(): Promise<DoctorResult> {
    return this.api.request("POST", "/v1/admin/doctor", {});
  }
}
