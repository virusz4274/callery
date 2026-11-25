'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import useSWRInfinite from 'swr/infinite';
import { useUser } from '@/lib/auth/client';
import type { FileSystemFolderPage, FileSystemNode } from '@/lib/types';
import { authFetch } from '@/lib/api-client';
import { fileFolderPageKey } from '@/lib/contact-cache-keys';
import { useRecordingWorkspace } from '@/hooks/use-recording-workspace';
import { deleteRecordings } from '@/app/actions/delete-recordings';
import { useToast } from '@/components/toast-provider';
import { buildLoginRedirectHref } from '@/lib/auth-redirect';

export function useFileBrowser() {
    const router = useRouter();
    const { user, isUserLoading } = useUser();
    const { toast } = useToast();

    const [selectedFolders, setSelectedFolders] = useState<{ id: string; name: string }[]>([]);
    const path = useMemo(() => selectedFolders.map(folder => folder.id), [selectedFolders]);
    const workspace = useRecordingWorkspace();
    const [recordingToDelete, setRecordingToDelete] = useState<string | null>(null);
    const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);

    const { data, error, isLoading, isValidating, size, setSize, mutate } = useSWRInfinite<FileSystemFolderPage>(
        (index, previous: FileSystemFolderPage | null) => {
            if (!user || index > 0 && !previous?.nextCursor) return null;
            return fileFolderPageKey(user.id, path, previous?.nextCursor ?? null);
        },
        async ([, , folderPath, cursor]: ReturnType<typeof fileFolderPageKey>) => {
            const params = new URLSearchParams();
            for (const segment of folderPath.length ? folderPath : ['']) params.append('folder', segment);
            if (cursor) params.set('cursor', cursor);
            const response = await authFetch(`/api/filesystem?${params}`);
            if (!response.ok) throw new Error('File browser unavailable. Please retry.');
            return await response.json() as FileSystemFolderPage;
        },
        { errorRetryCount: 3 },
    );
    const first = data?.[0];
    const hasMore = Boolean(data?.at(-1)?.nextCursor);
    const breadcrumbItems = (first?.folderExists ? first.folders : [{ id: 'root', name: 'Home' }, ...selectedFolders])
        .map((folder, index) => ({ name: folder.name, newPath: path.slice(0, index) }));
    const setPath = (newPath: string[]) => setSelectedFolders(current => current.slice(0, newPath.length));

    useEffect(() => {
        if (!path.length || first?.folderExists !== false) return;
        const timer = setTimeout(() => setSelectedFolders(previous => previous.slice(0, -1)), 0);
        return () => clearTimeout(timer);
    }, [path.length, first?.folderExists]);

    const items = useMemo(() => {
        return [...new Map(data?.flatMap(page => page.items.map(item => [item.id, item] as const))).values()];
    }, [data]);

    useEffect(() => {
        if (!isUserLoading && !user) {
            router.replace(buildLoginRedirectHref('/files'));
        }
    }, [isUserLoading, router, user]);

    const handleNodeClick = async (node: FileSystemNode) => {
        if (node.type === 'folder') {
            setSelectedFolders(previous => [...previous, { id: node.id, name: node.name }]);
            return;
        }

        const recordingId = node.recordingId || node.id.replace('file-', '');
        workspace.openId(recordingId);
    };

    const handleDeleteClick = (node: FileSystemNode) => {
        if (node.type !== 'file') {
            return;
        }

        setRecordingToDelete(node.recordingId || node.id.replace('file-', ''));
        setIsDeleteModalOpen(true);
    };

    const confirmDelete = async () => {
        if (!recordingToDelete) {
            return;
        }

        setIsDeleting(true);
        try {
            const result = await deleteRecordings([recordingToDelete]);
            if (result.success) {
                if (workspace.id === recordingToDelete) workspace.close();
                setIsDeleteModalOpen(false);
                setRecordingToDelete(null);
                void mutate();
                router.refresh();
                toast({
                    title: 'Deleted',
                    description: result.message,
                    status: 'success',
                });
            } else {
                toast({
                    title: 'Delete Failed',
                    description: result.message,
                    status: 'danger',
                });
            }
        } catch (error) {
            console.error('Error deleting recording:', error);
            toast({
                title: 'Delete Failed',
                description: 'Failed to delete recording. Please try again.',
                status: 'danger',
            });
        } finally {
            setIsDeleting(false);
        }
    };

    return {
        breadcrumbItems,
        isDeleteModalOpen,
        isDeleting,
        isUserLoading,
        isLoading,
        error,
        hasMore,
        isLoadingMore: isValidating && Boolean(data && size > data.length),
        loadMore: () => { if (hasMore && size === data?.length) void setSize(size + 1).catch(() => {}); },
        retry: () => { void mutate(); },
        items,
        workspace,
        user,
        setIsDeleteModalOpen,
        setPath,
        confirmDelete,
        handleDeleteClick,
        handleNodeClick,
    };
}
