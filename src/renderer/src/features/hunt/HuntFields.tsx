import type { HuntConfig } from '@shared/types/domain'
import { policies, type PolicyChoice } from './huntPresentation'
import s from './hunt.module.css'

export type Tuning = Pick<HuntConfig, 'batchSize' | 'concurrency' | 'targetGroups' | 'turnCap'>
const limits = {
  batchSize: ['每批数量', 8],
  concurrency: ['并发数', 3],
  targetGroups: ['目标组数', 30],
  turnCap: ['轮次上限', 100]
} as const
export function PerformanceFields({
  value,
  onChange,
  live = false
}: {
  value: Tuning
  onChange: (value: Tuning) => void
  live?: boolean
}) {
  return (
    <div className={s.fields}>
      {(Object.keys(limits) as (keyof Tuning)[]).map((key) => {
        const [label, max] = limits[key]
        if (live && key === 'targetGroups') return null
        return (
          <label key={key}>
            {label}
            <input
              aria-label={label}
              type="number"
              required
              min={1}
              max={max}
              value={Number.isNaN(value[key]) ? '' : value[key]}
              onChange={(e) => onChange({ ...value, [key]: e.currentTarget.valueAsNumber })}
            />
          </label>
        )
      })}
    </div>
  )
}
export function SavePolicyField({
  value,
  onChange,
  disabled = false
}: {
  value: PolicyChoice
  onChange: (v: PolicyChoice) => void
  disabled?: boolean
}) {
  return (
    <label>
      保存策略
      <select aria-label="保存策略" value={value} disabled={disabled}
        onChange={(e) => onChange(e.target.value as PolicyChoice)}>
        {Object.entries(policies).map(([id, name]) => (
          <option value={id} key={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  )
}
