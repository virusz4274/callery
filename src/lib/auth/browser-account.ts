import 'server-only';
import { getAuthSubjectFromSession } from '@/lib/auth-utils';
import { findUserByAuthSubject } from '@/lib/db/users';

/** Browser handoffs compare /me's account ID to the current signed-in profile. */
export async function currentBrowserAccount() {
    const subject = await getAuthSubjectFromSession();
    if (!subject) return null;
    const user = await findUserByAuthSubject(subject, { projection: { _id: 1, email: 1, role: 1 } });
    return user ? { subject, id: user._id.toHexString(), email: user.email, isAdmin: user.role === 'admin' } : null;
}
