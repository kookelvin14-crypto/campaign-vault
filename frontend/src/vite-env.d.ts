/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_PROVIDER?: string;
  readonly VITE_BLOCKFROST_PROJECT_ID?: string;
  readonly VITE_KOIOS_TOKEN?: string;
  readonly VITE_KOIOS_URL?: string;
  readonly VITE_FEE_ADDRESS?: string;
  readonly VITE_FEE_BPS?: string;
  readonly VITE_SETTINGS_POLICY_ID?: string;
  readonly VITE_SETTINGS_TOKEN_NAME?: string;
  readonly VITE_SETTINGS_ADDRESS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
