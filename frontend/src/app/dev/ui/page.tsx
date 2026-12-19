import { notFound } from 'next/navigation';
import { UiSamples } from './samples';

/** Component sheet for visual checks during development; absent from production builds. */
export default function UiSamplesPage() {
  if (process.env.NODE_ENV === 'production') notFound();
  return <UiSamples />;
}
