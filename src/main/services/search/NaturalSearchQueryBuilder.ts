import type { SQLInputValue } from 'node:sqlite'
import type { NaturalSearchCondition, NaturalSearchExpression, SmartCollectionRule } from '@shared/types/domain'
import { COLOR_BUCKETS, type ColorBucket } from '@shared/constants/colorBuckets'
import { buildColorBucketPredicate } from '../../database/colorBucketSql'
import { SmartCollectionQueryBuilder, type SqlPredicate } from '../smartCollections/SmartCollectionQueryBuilder'

export class NaturalSearchQueryBuilder {
  private readonly smart = new SmartCollectionQueryBuilder()
  private index = 0

  build(expression: NaturalSearchExpression): SqlPredicate {
    this.index = 0
    const params: Record<string, SQLInputValue> = {}
    return { sql: this.expression(expression, params), params }
  }

  private expression(expression: NaturalSearchExpression, params: Record<string, SQLInputValue>): string {
    if ('field' in expression) return this.condition(expression, params)
    if (expression.operator === 'not') return `NOT (${this.expression(expression.child, params)})`
    const children = expression.children.map((child) => this.expression(child, params))
    return `(${children.join(expression.operator === 'and' ? ' AND ' : ' OR ')})`
  }

  private condition(condition: NaturalSearchCondition, params: Record<string, SQLInputValue>): string {
    const index = this.index++
    if (condition.field === 'freeText') {
      const key = `ns${index}`
      params[key] = `%${escapeLike(condition.value)}%`
      return `(a.filename LIKE @${key} ESCAPE '\\' OR COALESCE(aia.description,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(a.notes,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_object,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_object_label,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_scene,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_scene_label,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_style,'') LIKE @${key} ESCAPE '\\'
        OR COALESCE(aia.primary_style_label,'') LIKE @${key} ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM asset_ai_terms nsait WHERE nsait.asset_id=a.id AND nsait.type IN ('object','scene','style')
          AND (nsait.value LIKE @${key} ESCAPE '\\' OR nsait.normalized_value LIKE @${key} ESCAPE '\\'))
        OR EXISTS (SELECT 1 FROM asset_tags nsat JOIN tags nst ON nst.id=nsat.tag_id WHERE nsat.asset_id=a.id AND nst.name LIKE @${key} ESCAPE '\\')
        OR EXISTS (SELECT 1 FROM asset_folders nsaf JOIN folders nsf ON nsf.id=nsaf.folder_id WHERE nsaf.asset_id=a.id AND nsf.name LIKE @${key} ESCAPE '\\'))`
    }
    if (condition.field === 'color') return buildColorBucketPredicate(condition.value as ColorBucket, `ns${index}_color`, params)
    const rule = toSmartRule(condition, index)
    const built = this.smart.build({ name: 'search', matchMode: 'all', rules: [rule] })
    let sql = built.sql
    for (const key of Object.keys(built.params).sort((a, b) => b.length - a.length)) {
      const next = `ns${index}_${key}`
      sql = sql.replace(new RegExp(`@${escapeRegExp(key)}\\b`, 'g'), `@${next}`)
      params[next] = built.params[key]!
    }
    return sql
  }
}

function toSmartRule(condition: Exclude<NaturalSearchCondition, { field: 'freeText' }>, index: number): SmartCollectionRule {
  const id = `natural-${index}`
  if (condition.field === 'object') return { id, field: 'aiObject', operator: 'equals', value: condition.value }
  if (condition.field === 'scene') return { id, field: 'aiScene', operator: 'equals', value: condition.value }
  if (condition.field === 'style') return { id, field: 'aiStyle', operator: 'equals', value: condition.value }
  if (condition.field === 'color') return { id, field: 'colorHex', operator: 'near', value: COLOR_BUCKETS[condition.value as ColorBucket]?.hex ?? '#808080' }
  if (condition.field === 'favorite') return { id, field: 'favorite', operator: 'is', value: condition.value }
  if (condition.field === 'folder' || condition.field === 'tag') return { id, field: condition.field, operator: 'is', value: condition.value }
  if (condition.field === 'orientation') return { id, field: 'orientation', operator: 'is', value: condition.value }
  if (condition.field === 'importedDate') return { id, field: 'importedAt', operator: condition.value === 'today' ? 'today' : condition.value === 'last_7_days' ? 'last7' : 'last30', value: null }
  if (condition.field === 'filename') return { id, field: 'filename', operator: condition.operator, value: condition.value }
  if (condition.field === 'description') return { id, field: 'aiDescription', operator: condition.operator, value: condition.value }
  return { id, field: 'extension', operator: 'equals', value: condition.value }
}

function escapeLike(value: string): string { return value.replace(/[\\%_]/g, '\\$&') }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
