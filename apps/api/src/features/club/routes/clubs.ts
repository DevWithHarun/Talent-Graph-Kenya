import { Router } from 'express';
import { ClubSchema, type Club } from '@workspace/contracts';

const clubs: Club[] = [
  { id: 'club_001', name: 'Nairobi City FC', country: 'Kenya', status: 'active' },
  { id: 'club_002', name: 'Kisumu Stars', country: 'Kenya', status: 'pending' },
];

export const clubsRouter = Router();

clubsRouter.get('/', (_req, res) => {
  res.json({ items: clubs, total: clubs.length });
});

clubsRouter.post('/', (req, res) => {
  const parsed = ClubSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      message: 'Invalid club payload',
      issues: parsed.error.issues,
    });
  }

  clubs.push(parsed.data);

  return res.status(201).json({
    message: 'Club created',
    item: parsed.data,
  });
});
