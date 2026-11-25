export function transcriptionProviderV1Url(base: string, path: string): string {
    return `${base.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/${path}`;
}
