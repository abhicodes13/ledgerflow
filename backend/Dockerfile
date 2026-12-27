# 1. Start with an official, lightweight Node.js Linux environment
FROM node:20-alpine

# 2. Create and move into a folder named /app inside the container
WORKDIR /app

# 3. Copy package.json and package-lock.json first (for fast caching)
COPY package*.json ./

# 4. Install only production dependencies (skips dev tools)
RUN npm ci --only=production

# 5. Copy the rest of your backend source code into /app
COPY . .

# 6. Document which port your Express server listens on (change if yours isn't 5000)
EXPOSE 5000

# 7. The command that starts your server when the container boots
CMD ["node", "server.js"]
