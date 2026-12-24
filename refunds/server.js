import { startService } from './service.js';

const s = await startService();
console.log(`Refund service on port ${s.port}. Approval screen: open /#key=YOUR_ADMIN_KEY`);
