import type { ErrorRendererProps, JsonValue } from './parts';
import { ErrorBody, ErrorDetails, creditsText, numberText, readNumber, readString } from './parts';
import { useBalanceDisplay } from '~/hooks/useBalanceSummary';
import { formatBalanceAmount } from '~/utils';
import { useLocalize } from '~/hooks';

type GenerationRow = {
  model: string;
  promptTokens: string;
  completionTokens: string;
};

function readGeneration(generation: JsonValue): GenerationRow | null {
  if (typeof generation !== 'object' || generation === null || Array.isArray(generation)) {
    return null;
  }

  const model = readString(generation, 'model');
  const promptTokens = readNumber(generation, 'promptTokens');
  const completionTokens = readNumber(generation, 'completionTokens');

  if (model == null && promptTokens == null && completionTokens == null) {
    return null;
  }

  const availableTokens = [
    promptTokens != null ? numberText(promptTokens) : null,
    completionTokens != null ? numberText(completionTokens) : null,
  ].filter((token): token is string => token != null);

  return {
    model: model ?? availableTokens.join(', '),
    promptTokens: promptTokens != null ? numberText(promptTokens) : '—',
    completionTokens: completionTokens != null ? numberText(completionTokens) : '—',
  };
}

export default function BalanceError({ json }: ErrorRendererProps) {
  const localize = useLocalize();
  const { display, currency } = useBalanceDisplay();
  const balance = readNumber(json, 'balance');
  const tokenCost = readNumber(json, 'tokenCost');
  const promptTokens = readNumber(json, 'promptTokens');
  const generations = Array.isArray(json.generations)
    ? json.generations.map(readGeneration).filter((row): row is GenerationRow => row != null)
    : [];

  /** Same figures the balance summary shows: money for `currency`, none at all for `percent` */
  let summary = localize('com_error_limit_reached');
  if (tokenCost != null && balance != null) {
    if (display === 'percent') {
      summary = localize('com_error_token_balance_hidden');
    } else {
      const amount = (value: number) =>
        display === 'credits' ? creditsText(value) : formatBalanceAmount(value, display, currency);
      summary = localize(
        display === 'currency' ? 'com_error_token_balance_currency' : 'com_error_token_balance',
        { 0: amount(tokenCost), 1: amount(balance) },
      );
    }
  }

  return (
    <ErrorBody>
      <p>{summary}</p>
      {promptTokens != null ? (
        <p className="text-text-secondary">
          {localize('com_error_token_balance_prompt', { 0: numberText(promptTokens) })}
        </p>
      ) : null}
      {generations.length > 0 ? (
        <ErrorDetails label={localize('com_error_token_balance_generations')}>
          <ul className="list-none space-y-0.5">
            {generations.map((generation, index) => (
              <li key={index}>
                {localize('com_error_token_balance_generation', {
                  0: generation.model,
                  1: generation.promptTokens,
                  2: generation.completionTokens,
                })}
              </li>
            ))}
          </ul>
        </ErrorDetails>
      ) : null}
    </ErrorBody>
  );
}
