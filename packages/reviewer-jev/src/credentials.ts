import { ApiKeyStore, findApiKey, inspectSavedApiKey, saveApiKey } from "@poppet/credentials";

export const jevCredentialId = "jev";
export const jevApiKeyEnv = "POPPET_JEV_API_KEY";

export const findJevApiKey = findApiKey(jevCredentialId, jevApiKeyEnv);

export const saveJevApiKey = saveApiKey(jevCredentialId);

export const removeJevApiKey = ApiKeyStore.use((store) => store.remove(jevCredentialId));

export const inspectSavedJevKey = (directory: string) =>
  inspectSavedApiKey(jevCredentialId, jevApiKeyEnv, directory);
