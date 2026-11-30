import { describe, it, expect } from 'vitest'
import { getCampaignPollInterval } from '@/hooks/useCampaignDetails'
import { CampaignStatus } from '@/types'

describe('getCampaignPollInterval', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')

  it('faz polling de campanha enviando, mais rápido quanto menor', () => {
    expect(getCampaignPollInterval(CampaignStatus.SENDING, 10, undefined, now)).toBe(5000)
    expect(getCampaignPollInterval(CampaignStatus.SENDING, 5000, undefined, now)).toBe(15000)
    expect(getCampaignPollInterval(CampaignStatus.SCHEDULED, 50000, undefined, now)).toBe(60000)
  })

  it('para 5 min depois de concluída', () => {
    expect(getCampaignPollInterval(CampaignStatus.COMPLETED, 10, '2026-11-30T11:58:00Z', now)).toBe(5000)
    expect(getCampaignPollInterval(CampaignStatus.COMPLETED, 10, '2026-11-30T11:50:00Z', now)).toBe(false)
  })

  it('não faz polling de rascunho, pausada ou sem status', () => {
    expect(getCampaignPollInterval(CampaignStatus.DRAFT, 10, undefined, now)).toBe(false)
    expect(getCampaignPollInterval(CampaignStatus.PAUSED, 10, undefined, now)).toBe(false)
    expect(getCampaignPollInterval(undefined, 0, undefined, now)).toBe(false)
  })
})
