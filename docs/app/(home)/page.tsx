import { checkEdition, HomeEditionView } from '@spunto/brand-kit/home';
import { HOME } from '@/lib/home';

// The home is ours (lib/home.ts), drawn by the brand kit's sections; its words and figures change there. The page
// is rendered at build (static export): what the kit finds wrong with the edition stops the build, the CI's too.
const issues = checkEdition(HOME);
for (const i of issues.filter((i) => i.level === 'warning')) console.warn(`lib/home.ts${i.section ? ` (${i.section})` : ''}: ${i.message}`);
const errors = issues.filter((i) => i.level === 'error');
if (errors.length) {
  throw new Error(`lib/home.ts:\n${errors.map((i) => `- ${i.section ? `${i.section}: ` : ''}${i.message}`).join('\n')}`);
}

export default function HomePage() {
  // English only, its links as they are (/docs… on this site): the kit's defaults.
  return <HomeEditionView edition={HOME} locale="en" />;
}
