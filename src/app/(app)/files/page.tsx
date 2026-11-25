'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Skeleton } from '@heroui/react';
import { FileBrowserPage } from '@/components/pages/file-browser-page';
import { useUser } from '@/lib/auth/client';
import { buildLoginRedirectHref } from '@/lib/auth-redirect';

export default function FilesPage() {
    const { user, isUserLoading } = useUser();
    const router = useRouter();
    const pathname = usePathname();

    useEffect(() => {
        if (!isUserLoading && !user) router.replace(buildLoginRedirectHref(pathname));
    }, [isUserLoading, pathname, router, user]);

    if (!user) return <div className="mx-auto max-w-7xl space-y-8">
        <Skeleton className="h-14 w-72" />
        <Skeleton className="h-[420px]" />
    </div>;

    return <FileBrowserPage key={user.id} />;
}
