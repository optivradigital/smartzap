import { useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useParams, useNavigate } from '@/lib/navigation';
import { toast } from 'sonner';
import { campaignService } from '../services';
import { CampaignStatus, MessageStatus, Message } from '../types';

const POST_COMPLETION_WINDOW_MS = 5 * 60 * 1000;

/**
 * Intervalo de polling do detalhe da campanha (substitui o Supabase Realtime do navegador).
 * Ativa (enviando/agendada, ou concluída há menos de 5 min): mais rápido quanto menor a campanha.
 * Fora disso: false (sem polling; a tela mostra o botão "Atualizar").
 */
export function getCampaignPollInterval(
  status: CampaignStatus | undefined,
  recipients: number,
  completedAt: string | undefined,
  now: number = Date.now()
): number | false {
  const active = status === CampaignStatus.SENDING || status === CampaignStatus.SCHEDULED ||
    (status === CampaignStatus.COMPLETED && (!completedAt || now - new Date(completedAt).getTime() < POST_COMPLETION_WINDOW_MS));
  if (!active) return false;
  if (recipients < 1000) return 5000;
  if (recipients <= 10000) return 15000;
  return 60000;
}

export const useCampaignDetailsController = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchTerm, setSearchTerm] = useState('');
  const [isRefreshing, setIsRefreshing] = useState(false);
  // Starts at 500 for fast first load; expands to total if there are more records
  const [fetchLimit, setFetchLimit] = useState(500);

  // Fetch campaign data
  const campaignQuery = useQuery({
    queryKey: ['campaign', id],
    queryFn: () => campaignService.getById(id!),
    enabled: !!id && !id.startsWith('temp_'),
    staleTime: 5000,
  });

  const campaign = campaignQuery.data;

  const pollInterval = getCampaignPollInterval(campaign?.status, campaign?.recipients || 0, campaign?.completedAt);
  const isRealtimeConnected = pollInterval !== false;
  const shouldShowRefreshButton = !isRealtimeConnected;

  // Fetch messages with optional polling
  const messagesQuery = useQuery({
    queryKey: ['campaignMessages', id, fetchLimit],
    queryFn: () => campaignService.getMessages(id!, { limit: fetchLimit }),
    enabled: !!id,
    staleTime: 5000,
    refetchInterval: pollInterval,
  });

  // Auto-expand: if the first batch has more records, refetch with the real total
  useEffect(() => {
    const total = messagesQuery.data?.pagination?.total;
    if (total && total > fetchLimit) {
      setFetchLimit(total);
    }
  }, [messagesQuery.data?.pagination?.total, fetchLimit]);

  // Add polling to campaign query too
  const campaignWithPolling = useQuery({
    queryKey: ['campaign', id],
    queryFn: () => campaignService.getById(id!),
    enabled: !!id && !id.startsWith('temp_'),
    staleTime: 5000,
    refetchInterval: pollInterval,
  });

  // Use the campaign data (prefer the polling-enabled query)
  const activeCampaign = campaignWithPolling.data || campaign;

  // Extract messages from paginated response
  const messages: Message[] = useMemo(() => {
    const data = messagesQuery.data;
    if (!data) return [];
    return data.messages || [];
  }, [messagesQuery.data]);

  // Manual refresh function
  const refetch = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        campaignQuery.refetch(),
        messagesQuery.refetch(),
      ]);
      toast.success('Dados atualizados');
    } catch {
      toast.error('Erro ao atualizar dados');
    } finally {
      setIsRefreshing(false);
    }
  };

  // Pause mutation
  const pauseMutation = useMutation({
    mutationFn: () => campaignService.pause(id!),
    onSuccess: () => {
      toast.success('Campanha pausada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['campaign', id] });
      queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: () => {
      toast.error('Erro ao pausar campanha');
    }
  });

  // Resume mutation
  const resumeMutation = useMutation({
    mutationFn: () => campaignService.resume(id!),
    onSuccess: () => {
      toast.success('Campanha retomada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['campaign', id] });
      queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: () => {
      toast.error('Erro ao retomar campanha');
    }
  });

  // Start mutation (for scheduled campaigns)
  const startMutation = useMutation({
    mutationFn: () => campaignService.start(id!),
    onSuccess: () => {
      toast.success('Campanha iniciada com sucesso');
      queryClient.invalidateQueries({ queryKey: ['campaign', id] });
      queryClient.invalidateQueries({ queryKey: ['campaigns'] });
    },
    onError: () => {
      toast.error('Erro ao iniciar campanha');
    }
  });

  const filteredMessages = useMemo(() => {
    if (!messages) return [];
    return messages.filter(m =>
      m.contactName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      m.contactPhone.includes(searchTerm)
    );
  }, [messages, searchTerm]);

  // Calculate real stats from messages (fallback if campaign stats not available)
  const realStats = useMemo(() => {
    if (!messages || messages.length === 0) return null;
    const sent = messages.filter(m => m.status === MessageStatus.SENT || m.status === MessageStatus.DELIVERED || m.status === MessageStatus.READ).length;
    const failed = messages.filter(m => m.status === MessageStatus.FAILED).length;
    const delivered = messages.filter(m => m.status === MessageStatus.DELIVERED || m.status === MessageStatus.READ).length;
    const read = messages.filter(m => m.status === MessageStatus.READ).length;
    return { sent, failed, delivered, read, total: messages.length };
  }, [messages]);

  // Actions
  const handlePause = () => {
    if (activeCampaign?.status === CampaignStatus.SENDING) {
      pauseMutation.mutate();
    }
  };

  const handleResume = () => {
    if (activeCampaign?.status === CampaignStatus.PAUSED) {
      resumeMutation.mutate();
    }
  };

  const handleStart = () => {
    if (activeCampaign?.status === CampaignStatus.SCHEDULED || activeCampaign?.status === CampaignStatus.DRAFT) {
      startMutation.mutate();
    }
  };

  // Can perform actions?
  const canPause = activeCampaign?.status === CampaignStatus.SENDING;
  const canResume = activeCampaign?.status === CampaignStatus.PAUSED;
  const canStart = activeCampaign?.status === CampaignStatus.SCHEDULED || activeCampaign?.status === CampaignStatus.DRAFT;

  // Export campaign messages as CSV download
  const onExportCsv = () => {
    const allMessages = messagesQuery.data?.messages || [];
    if (!allMessages.length) return;

    const statusLabels: Record<string, string> = {
      sent: 'Enviado', delivered: 'Entregue', read: 'Lido', failed: 'Falhou', pending: 'Pendente',
      invalid: 'Sem WhatsApp', 'Não existe': 'Sem WhatsApp',
    };

    const rows = [
      ['Destinatário', 'Telefone', 'Status', 'Enviado em', 'Entregue em', 'Lido em', 'Erro'],
      ...allMessages.map(m => [
        m.contactName || '',
        m.contactPhone || '',
        statusLabels[m.status] || m.status,
        m.sentAt ? new Date(m.sentAt).toLocaleString('pt-BR') : '',
        m.deliveredAt ? new Date(m.deliveredAt).toLocaleString('pt-BR') : '',
        m.readAt ? new Date(m.readAt).toLocaleString('pt-BR') : '',
        m.error || '',
      ]),
    ];

    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `campanha-${activeCampaign?.name || id}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return {
    campaign: activeCampaign,
    messages: filteredMessages,
    isLoading: campaignQuery.isLoading || messagesQuery.isLoading,
    searchTerm,
    setSearchTerm,
    navigate,
    realStats,
    messageStats: messagesQuery.data?.stats,
    // "Ao vivo" = polling ativo
    isRealtimeConnected,
    shouldShowRefreshButton,
    isRefreshing,
    refetch,
    // Actions
    onPause: handlePause,
    onResume: handleResume,
    onStart: handleStart,
    isPausing: pauseMutation.isPending,
    isResuming: resumeMutation.isPending,
    isStarting: startMutation.isPending,
    canPause,
    canResume,
    canStart,
    onExportCsv,
  };
};
