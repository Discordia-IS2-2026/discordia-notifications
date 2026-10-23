import { PrismaPg } from '@prisma/adapter-pg';

import { config } from '../../config/index.js';
import { PrismaClient } from '../../generated/prisma/client.js';

const adapter = new PrismaPg({
  connectionString: config.database.url,
});

export const prisma = new PrismaClient({ adapter });

export const disconnectPrisma = async (): Promise<void> => {
  await prisma.$disconnect();
};
