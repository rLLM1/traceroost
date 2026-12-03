import { goToHelp } from '../state'

// An empty log field does not prove that an event happened, or that OTel can recover it.
export function LogIngestionNote({ feature }: { feature: string }) {
  return (
    <div style="margin-top:8px;font-size:11px;color:var(--muted);line-height:1.5">
      This source has no {feature} detail for this trace.{' '}
      <button type="button" class="link-btn" onClick={() => goToHelp('help-config')}>
        Configuring OTel ingestion
      </button>{' '}may capture additional detail in future traces when the agent emits it.
    </div>
  )
}
