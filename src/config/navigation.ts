
import {
    Users,
    LayoutDashboard,
    Folder,
    Upload,
    AudioLines,
    Shield,
    Sparkles,
    CreditCard,
    Settings,
    Megaphone,
    Inbox
} from 'lucide-react';
import { publicSitePolicy } from '@/lib/public-site-policy';

export const navigationConfig = {
    main: [
        { href: '/recordings', name: 'Recordings', icon: LayoutDashboard },
        { href: '/transcription', name: 'Transcription', icon: AudioLines },
        { href: '/contacts', name: 'Contacts', icon: Users },
        { href: '/files', name: 'Files', icon: Folder },
        { href: '/upload', name: 'Upload', icon: Upload },
    ],
    admin: [
        { href: '/admin', name: 'Dashboard', icon: LayoutDashboard },
        { href: '/admin/users', name: 'Users', icon: Users },
        ...(publicSitePolicy().managedEnabled ? [{ href: '/admin/support', name: 'Support', icon: Inbox }] : []),
        { href: '/admin/plans', name: 'Plans', icon: CreditCard },
        { href: '/admin/announcements', name: 'Announcements', icon: Megaphone },
        { href: '/admin/settings', name: 'Settings', icon: Settings },
    ],
    get public() {
        const { managedEnabled, marketingHref } = publicSitePolicy();
        return [
            ...(marketingHref ? [{ href: marketingHref, name: 'Website', icon: Sparkles }] : []),
            ...(managedEnabled ? [{ href: '/pricing', name: 'Pricing', icon: CreditCard }] : []),
        ];
    },
    adminLink: { href: '/admin', name: 'Admin', icon: Shield },
};
