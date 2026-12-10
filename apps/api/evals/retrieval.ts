// R5 (Main Plan F6 acceptance: "precision of at least 0.8 on 50 labelled questions"): the retrieval evaluation.
//
// A SYNTHETIC owner archive (40 memories, 8 life records) and 50 questions, each labelled with the records that are
// relevant to it. Each question goes through the real retrieval path (memory/capture.ts retrieveForMessage, which also
// recalls life records), and we measure:
//   precision  of everything retrieved, the share that is relevant (micro-averaged over all questions);
//   recall     of everything relevant, the share that was retrieved;
//   hit rate   the share of questions for which at least one relevant record was retrieved.
// The acceptance criterion is precision >= 0.8. A hit rate floor (>= 0.8) stops the trivial way of meeting it
// (retrieving nothing). No AI provider is involved: this measures what EVIE would show a model, not what a model says.
import { retrieveForMessage } from '../src/memory/capture';
import type { Database } from '../src/db/types';

export interface CorpusMemory { key: string; content: string; category?: string; subject?: string; attribute?: string }
export interface CorpusLife { key: string; type: string; title: string; details?: Record<string, unknown> }
export interface LabelledQuestion { q: string; relevant: string[] }

export const MEMORIES: CorpusMemory[] = [
  { key: 'sister-city', content: 'My sister Meera lives in Lisbon', category: 'person', subject: 'meera', attribute: 'city' },
  { key: 'sister-job', content: 'Meera works as an architect', category: 'person', subject: 'meera', attribute: 'job' },
  { key: 'dentist', content: 'My dentist is Dr Iyer in Baner', category: 'person', subject: 'dentist', attribute: 'name' },
  { key: 'blood', content: 'My blood type is O positive', category: 'fact', subject: 'blood type', attribute: 'value' },
  { key: 'allergy', content: 'I am allergic to penicillin', category: 'fact' },
  { key: 'car', content: 'I drive a blue 2018 Honda City', category: 'fact', subject: 'car', attribute: 'model' },
  { key: 'car-service', content: 'The Honda is serviced every March at Sai Motors', category: 'routine' },
  { key: 'tea', content: 'I prefer masala chai without sugar', category: 'preference' },
  { key: 'coffee', content: 'I stopped drinking coffee in 2021', category: 'preference' },
  { key: 'run', content: 'I run 5 km every Sunday morning', category: 'routine' },
  { key: 'marathon', content: 'My goal is to finish the Pune half marathon', category: 'goal' },
  { key: 'bank', content: 'My savings account is with HDFC Bank', category: 'fact' },
  { key: 'insurance', content: 'My health insurance renews every April', category: 'fact' },
  { key: 'passport', content: 'My passport expires in August 2029', category: 'fact' },
  { key: 'college', content: 'I studied engineering at COEP', category: 'fact' },
  { key: 'first-job', content: 'My first job was at Infosys in Bangalore', category: 'event' },
  { key: 'wife-birthday', content: "Anjali's birthday is on 14 February", category: 'person' },
  { key: 'anniversary', content: 'Our wedding anniversary is on 3 December', category: 'event' },
  { key: 'son-school', content: 'Our son Arjun studies at Vidya Valley School', category: 'person' },
  { key: 'son-violin', content: 'Arjun plays the violin', category: 'person' },
  { key: 'violin-lesson', content: "Arjun's violin lesson is on Thursdays", category: 'routine' },
  { key: 'dog', content: 'Our dog Bruno is a beagle', category: 'fact' },
  { key: 'vet', content: "Bruno's vet is Dr Shah on FC Road", category: 'person' },
  { key: 'balcony', content: 'We grow tomatoes and basil on the balcony', category: 'routine' },
  { key: 'spare-key', content: 'The neighbour Mr Kulkarni keeps a spare house key', category: 'fact' },
  { key: 'router', content: 'The wifi router is in the study', category: 'fact' },
  { key: 'laptop', content: 'My work laptop is a ThinkPad X1', category: 'fact' },
  { key: 'standup', content: 'Team standup is at 10 am on weekdays', category: 'routine' },
  { key: 'manager', content: 'My manager is Priya Nair', category: 'person' },
  { key: 'japanese', content: 'I am learning Japanese on weekends', category: 'project' },
  { key: 'book', content: 'My favourite book is The Remains of the Day', category: 'preference' },
  { key: 'music', content: 'I enjoy Hindustani classical music', category: 'preference' },
  { key: 'kyoto', content: 'We visited Kyoto in October 2023', category: 'event' },
  { key: 'iceland', content: 'We plan to visit Iceland next summer', category: 'goal' },
  { key: 'parents', content: 'My parents live in Nashik', category: 'person' },
  { key: 'father-health', content: 'My father has high blood pressure', category: 'fact' },
  { key: 'vitamin', content: 'I take vitamin D supplements every morning', category: 'routine' },
  { key: 'gym', content: "My gym membership at Gold's ends in June", category: 'fact' },
  { key: 'fried-food', content: 'I avoid fried food on weekdays', category: 'preference' },
  { key: 'tax-folder', content: 'Income tax documents are kept in the blue folder', category: 'fact' },
];

export const LIFE: CorpusLife[] = [
  { key: 'L-meera', type: 'person', title: 'Meera', details: { description: 'Younger sister, an architect in Lisbon' } },
  { key: 'L-marathon', type: 'goal', title: 'Finish the Pune half marathon', details: { horizon: 'short' } },
  { key: 'L-school-decision', type: 'decision', title: 'Moving Arjun to Vidya Valley School' },
  { key: 'L-kyoto', type: 'event', title: 'Family trip to Kyoto' },
  { key: 'L-balcony', type: 'project', title: 'Balcony vegetable garden' },
  { key: 'L-nashik', type: 'place', title: 'Nashik family home' },
  { key: 'L-exercise', type: 'belief', title: 'Regular exercise improves my mood' },
  { key: 'L-japanese', type: 'experience', title: 'Learning Japanese' },
];

export const QUESTIONS: LabelledQuestion[] = [
  { q: 'Where does Meera live these days?', relevant: ['sister-city', 'sister-job', 'L-meera'] },
  { q: 'What does Meera do for work?', relevant: ['sister-job', 'sister-city', 'L-meera'] },
  { q: 'Who is my dentist?', relevant: ['dentist'] },
  { q: 'What is my blood type?', relevant: ['blood'] },
  { q: 'Am I allergic to any medicine like penicillin?', relevant: ['allergy'] },
  { q: 'Which car do I drive?', relevant: ['car', 'car-service'] },
  { q: 'When is the Honda due for servicing?', relevant: ['car-service', 'car'] },
  { q: 'How do I take my chai?', relevant: ['tea'] },
  { q: 'Do I still drink coffee?', relevant: ['coffee'] },
  { q: 'When do I go for my run?', relevant: ['run'] },
  { q: 'How is the half marathon goal going?', relevant: ['marathon', 'L-marathon'] },
  { q: 'Which bank holds my savings?', relevant: ['bank'] },
  { q: 'When does the health insurance renew?', relevant: ['insurance'] },
  { q: 'When does my passport expire?', relevant: ['passport'] },
  { q: 'Where did I study engineering?', relevant: ['college'] },
  { q: 'Where was my first job?', relevant: ['first-job'] },
  { q: "When is Anjali's birthday?", relevant: ['wife-birthday'] },
  { q: 'When is our wedding anniversary?', relevant: ['anniversary'] },
  { q: 'Which school does Arjun attend?', relevant: ['son-school', 'son-violin', 'violin-lesson', 'L-school-decision'] },
  { q: 'What instrument does Arjun play?', relevant: ['son-violin', 'violin-lesson', 'son-school', 'L-school-decision'] },
  { q: 'Which day is the violin lesson?', relevant: ['violin-lesson', 'son-violin'] },
  { q: 'What breed is Bruno?', relevant: ['dog', 'vet'] },
  { q: "Who is Bruno's vet?", relevant: ['vet', 'dog'] },
  { q: 'What do we grow on the balcony?', relevant: ['balcony', 'L-balcony'] },
  { q: 'Who has the spare house key?', relevant: ['spare-key'] },
  { q: 'Where is the wifi router?', relevant: ['router'] },
  { q: 'What laptop do I use for work?', relevant: ['laptop'] },
  { q: 'What time is the team standup?', relevant: ['standup'] },
  { q: 'Who is my manager?', relevant: ['manager'] },
  { q: 'How is my Japanese coming along?', relevant: ['japanese', 'L-japanese'] },
  { q: 'What is my favourite book?', relevant: ['book'] },
  { q: 'What kind of music do I enjoy?', relevant: ['music'] },
  { q: 'When did we visit Kyoto?', relevant: ['kyoto', 'L-kyoto'] },
  { q: 'Where are we planning to travel next summer?', relevant: ['iceland'] },
  { q: 'Where do my parents live?', relevant: ['parents', 'L-nashik', 'father-health'] },
  { q: "How is my father's health?", relevant: ['father-health', 'parents'] },
  { q: 'Which supplements do I take?', relevant: ['vitamin'] },
  { q: 'When does the gym membership end?', relevant: ['gym'] },
  { q: 'What food do I avoid?', relevant: ['fried-food'] },
  { q: 'Where are the income tax documents?', relevant: ['tax-folder'] },
  { q: 'Tell me about the Nashik home', relevant: ['L-nashik', 'parents'] },
  { q: 'Does exercise help my mood?', relevant: ['L-exercise', 'run'] },
  { q: 'Why did we move Arjun to Vidya Valley?', relevant: ['L-school-decision', 'son-school', 'son-violin', 'violin-lesson'] },
  { q: 'What happened on the Kyoto trip?', relevant: ['L-kyoto', 'kyoto'] },
  { q: 'Is Meera an architect?', relevant: ['sister-job', 'sister-city', 'L-meera'] },
  { q: 'What is the vet address on FC Road?', relevant: ['vet', 'dog'] },
  { q: 'Is the dentist in Baner?', relevant: ['dentist'] },
  { q: 'Do I drink masala chai with sugar?', relevant: ['tea'] },
  { q: 'What did I stop drinking in 2021?', relevant: ['coffee'] },
  { q: 'Which ThinkPad model is my laptop?', relevant: ['laptop'] },
];

export interface RetrievalReport {
  questions: number;
  retrieved: number;
  relevantRetrieved: number;
  relevantTotal: number;
  precision: number;
  recall: number;
  hitRate: number;
  perQuestion: { q: string; retrieved: string[]; relevant: string[]; wrong: string[] }[];
}

/** Runs every question through the real retrieval path. `keyOf` maps a stored record id back to its corpus key. */
export async function evaluateRetrieval(db: Database, userId: string, keyOf: ReadonlyMap<string, string>, questions: readonly LabelledQuestion[] = QUESTIONS): Promise<RetrievalReport> {
  let retrieved = 0;
  let relevantRetrieved = 0;
  let relevantTotal = 0;
  let hits = 0;
  const perQuestion: RetrievalReport['perQuestion'] = [];
  for (const { q, relevant } of questions) {
    const r = await retrieveForMessage(db, userId, q);
    const keys = [...new Set([...r.memoryIds, ...r.historyIds, ...r.lifeIds].map((id) => keyOf.get(id) ?? `unknown:${id}`))];
    const good = keys.filter((k) => relevant.includes(k));
    retrieved += keys.length;
    relevantRetrieved += good.length;
    relevantTotal += relevant.length;
    if (good.length > 0) hits++;
    perQuestion.push({ q, retrieved: keys, relevant, wrong: keys.filter((k) => !relevant.includes(k)) });
  }
  const round = (x: number) => Math.round(x * 1000) / 1000;
  return {
    questions: questions.length,
    retrieved,
    relevantRetrieved,
    relevantTotal,
    precision: round(retrieved === 0 ? 0 : relevantRetrieved / retrieved),
    recall: round(relevantTotal === 0 ? 0 : relevantRetrieved / relevantTotal),
    hitRate: round(hits / questions.length),
    perQuestion,
  };
}
