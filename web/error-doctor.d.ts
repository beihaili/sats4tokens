export interface SecretPattern {
  re: RegExp;
  replacement: string;
}

export interface RedactResult {
  text: string;
  count: number;
}

export interface ErrorRule {
  id: string;
  test: (s: string) => boolean;
  title: string;
  summary: string;
  steps: string[];
  fixCommand: string;
}

export interface DiagnosisResult {
  id: string;
  matched: boolean;
  title: string;
  summary: string;
  steps: string[];
  fixCommand: string;
  sanitized: string;
  redactedCount: number;
}

export interface MountedErrorDoctor {
  diagnose: () => void;
}

export declare const SECRET_PATTERNS: SecretPattern[];
export declare const ERROR_RULES: ErrorRule[];
export declare function redactSecretsWithCount(raw: unknown): RedactResult;
export declare function redactSecrets(raw: unknown): string;
export declare function diagnoseError(raw: unknown): DiagnosisResult;
export declare function mountErrorDoctor(rootEl: Element | null | undefined): MountedErrorDoctor | null;
