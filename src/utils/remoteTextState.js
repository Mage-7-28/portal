import { StateEffect, StateField, Text } from '@codemirror/state'
import { invertedEffects } from '@codemirror/commands'
import { createTextModel, rawOffset } from './remoteTextModel.js'

/** 原始 Text 共享未修改的树节点；组合撤销恢复最早快照，避免换行元数据被历史合并丢失。 */
export const createRawTextState = rawText => {
  const restore = StateEffect.define()
  const fromText = rawDoc => ({ ...createTextModel(rawDoc.toString()), rawDoc })
  const field = StateField.define({
    create: () => fromText(Text.of(rawText.split('\n'))),
    update: (model, transaction) => {
      const restored = transaction.effects.filter(effect => effect.is(restore))
      if (restored.length) return fromText(restored[restored.length - 1].value)
      if (!transaction.docChanged) return model
      const changes = []
      transaction.changes.iterChanges((from, to, _fromB, _toB, inserted) => changes.push({ from, to, text: inserted.toString() }))
      let rawDoc = model.rawDoc
      for (const change of changes.reverse()) {
        rawDoc = rawDoc.replace(rawOffset(model, change.from), rawOffset(model, change.to), Text.of(change.text.replace(/\n/g, model.separator).split('\n')))
      }
      return fromText(rawDoc)
    }
  })
  const extension = invertedEffects.of(transaction => transaction.docChanged ? [restore.of(transaction.startState.field(field).rawDoc)] : [])
  return { field, extension }
}
