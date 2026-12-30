import type { ProviderPreset } from "./types.js";

export const PRESET_BASE_URLS: Record<ProviderPreset, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  groq: "https://api.groq.com/openai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  mistral: "https://api.mistral.ai/v1",
  ollama: "http://localhost:11434/v1",
  lmstudio: "http://localhost:1234/v1",
};

export const PRESET_ENV_VARS: Record<ProviderPreset, string> = {
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  mistral: "MISTRAL_API_KEY",
  ollama: "OLLAMA_BASE_URL",
  lmstudio: "LMSTUDIO_BASE_URL",
};

export const DEFAULT_PRESET_MODELS: Record<ProviderPreset, string> = {
  gemini: "gemini-2.0-flash",
  groq: "llama-3.1-8b-instant",
  cerebras: "llama3.1-8b",
  openrouter: "meta-llama/llama-3.1-8b-instruct:free",
  mistral: "mistral-small-latest",
  ollama: "llama3.2",
  lmstudio: "local-model",
};

export const DEFAULT_PRESET_ORDER: readonly ProviderPreset[] = [
  "gemini",
  "groq",
  "cerebras",
  "openrouter",
  "mistral",
];

export const LOCAL_PRESETS: readonly ProviderPreset[] = ["ollama", "lmstudio"];
