import { ApiKeyStore, findApiKey, inspectSavedApiKey, saveApiKey } from "@poppet/credentials";

export const geminiCredentialId = "gemini";
export const geminiApiKeyEnv = "POPPET_GEMINI_API_KEY";

export const findGeminiApiKey = findApiKey(geminiCredentialId, geminiApiKeyEnv);

export const saveGeminiApiKey = saveApiKey(geminiCredentialId);

export const removeGeminiApiKey = ApiKeyStore.use((store) => store.remove(geminiCredentialId));

export const inspectSavedGeminiKey = (directory: string) =>
  inspectSavedApiKey(geminiCredentialId, geminiApiKeyEnv, directory);
