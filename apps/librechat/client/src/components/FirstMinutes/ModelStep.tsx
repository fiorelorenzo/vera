/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The first minutes").
 *
 * Before the first screen, for whoever administers an installation where no model can answer: the one step with no Skip, so
 * nobody is walked on into a chat that would fail, though one can always leave. It leads to Models and accounts, which leads
 * back.
 */
import { useId } from 'react';
import { Button } from '@librechat/client';
import { Link } from 'react-router-dom';
import { useLocalize } from '~/hooks';
import Title from './Title';

export default function ModelStep() {
  const localize = useLocalize();
  const headingId = useId();
  return (
    <div className="mx-auto flex w-full max-w-md flex-col items-start gap-5">
      <Title
        id={headingId}
        title={localize('com_welcome_model_title')}
        text={localize('com_welcome_model_text')}
      />
      <Button asChild variant="primary" className="min-h-11">
        <Link to="/settings?area=models">{localize('com_welcome_model_open')}</Link>
      </Button>
    </div>
  );
}
