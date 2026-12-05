/** Attribute only ledger entries first observed in this buyer's turn. */
export function finalizeScenarioEvidence(entry, sellerModel) {
  const finalUsage = new Map(entry.usageAtEnd.map(row => [row.reservation_key, row]));
  for (const turn of entry.turns) {
    turn.usage = turn.usage.map(row => finalUsage.get(row.reservation_key) ?? row);
    const settled = task => turn.usage.some(row => row.task_type === task && row.provider === 'openai'
      && row.model === sellerModel && row.state === 'settled');
    turn.liveUnderstanding = turn.understanding?.state === 'ready' && settled('sari.customer.intent');
    turn.liveSellerDraft = turn.draft?.source === 'model' && settled('sari.reply');
  }
  entry.allBuyerRepliesVerifiedAsModelText = entry.turns.length > 0
    && entry.turns.every(turn => turn.liveSellerDraft && turn.finalText === 'model');
}
