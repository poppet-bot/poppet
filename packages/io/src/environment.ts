export const sessionEnvironmentNames = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
] as const;

export const childEnvironment = (
  names: ReadonlyArray<string>,
  extra: Readonly<Record<string, string>> = {},
) => {
  const environment: Record<string, string> = {};

  for (const name of names) {
    const value = process.env[name];

    if (value !== undefined) {
      environment[name] = value;
    }
  }

  return { ...environment, ...extra };
};
