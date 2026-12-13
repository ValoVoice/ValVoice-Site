/**
 * Vercel Routing Middleware — blocks all public HTTP access to /lib and /lib/*
 * before Vercel's static filesystem phase can serve backend modules, while leaving
 * serverless function imports (`require('../../lib/...')`) completely intact.
 */
export default function proxy(request) {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/lib' || pathname.startsWith('/lib/')) {
    return new Response('Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=0, must-revalidate',
      },
    });
  }
  return new Response('Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=0, must-revalidate',
    },
  });
}
