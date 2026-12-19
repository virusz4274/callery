import type { Contact } from '@/lib/types';

export function contactFilterLabel(contact?: Pick<Contact, 'name' | 'phoneNumbers' | 'company'> | null) {
    if (!contact) return 'Contact';
    return [contact.name, contact.phoneNumbers?.[0], contact.company].filter(Boolean).join(' · ') || 'Unknown contact';
}
