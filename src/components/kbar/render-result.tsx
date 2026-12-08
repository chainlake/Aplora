import { type ActionImpl, KBarResults, useMatches } from 'kbar';
import ResultItem from './result-item';

function renderResult({ item, active }: { item: ActionImpl | string; active: boolean }) {
  return typeof item === 'string' ? (
    <div className='text-muted-foreground px-4 py-2 text-sm uppercase'>{item}</div>
  ) : (
    <ResultItem action={item} active={active} />
  );
}

export default function RenderResults() {
  const { results } = useMatches();

  return <KBarResults items={results} onRender={renderResult} />;
}
