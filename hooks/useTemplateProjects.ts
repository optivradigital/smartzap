
import { useState } from 'react';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import { templateProjectService, CreateTemplateProjectDTO } from '@/services/templateProjectService';
import { useCurrentUser } from './useCurrentUser';
import { toast } from 'sonner';
import { useRouter } from 'next/navigation';

// --- Queries ---

export const useTemplateProjectsQuery = () => {
    const { user } = useCurrentUser();
    const orgId = user?.organizationId ?? null;
    return useQuery({
        queryKey: ['template_projects', orgId],
        queryFn: templateProjectService.getAll,
        refetchInterval: 15 * 1000,
    });
};

export const useTemplateProjectDetailsQuery = (id: string) => {
    return useQuery({
        queryKey: ['template_projects', id],
        queryFn: () => templateProjectService.getById(id),
        refetchInterval: 10 * 1000,
    });
};

// --- Mutations ---

export const useTemplateProjectMutations = () => {
    const queryClient = useQueryClient();
    const router = useRouter();
    const [isCreating, setIsCreating] = useState(false);

    const createProjectMutation = useMutation({
        mutationFn: async (dto: CreateTemplateProjectDTO) => {
            setIsCreating(true);
            return await templateProjectService.create(dto);
        },
        onSuccess: (project) => {
            // Invalidate list
            queryClient.invalidateQueries({ queryKey: ['template_projects'] });
            toast.success('Projeto criado com sucesso');
            // Navigate to details
            router.push(`/templates/${project.id}`);
        },
        onError: (error) => {
            console.error('Error creating project:', error);
            toast.error('Erro ao criar projeto');
        },
        onSettled: () => {
            setIsCreating(false);
        }
    });

    const deleteProjectMutation = useMutation({
        mutationFn: templateProjectService.delete,
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: ['template_projects'] });
            toast.success('Projeto excluído');
            router.push('/templates');
        },
        onError: (error) => {
            console.error('Error deleting project:', error);
            toast.error('Erro ao excluir projeto');
        }
    });

    return {
        createProject: createProjectMutation.mutateAsync,
        deleteProject: deleteProjectMutation.mutateAsync,
        isCreating,
        isDeleting: deleteProjectMutation.isPending
    };
};
