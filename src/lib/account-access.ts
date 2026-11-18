/** Revocation is permanent even after an administrator restores account access. */
export function credentialSurvivesRevocation(issuedAt: unknown, revokedAt?: Date): boolean {
    if (!revokedAt) return true;
    const issued = issuedAt instanceof Date ? issuedAt.getTime()
        : typeof issuedAt === 'string' ? Date.parse(issuedAt)
        : typeof issuedAt === 'number' ? issuedAt : NaN;
    return Number.isFinite(issued) && Number.isFinite(revokedAt.getTime()) && issued > revokedAt.getTime();
}
