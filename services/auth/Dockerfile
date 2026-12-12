FROM node:22-alpine
WORKDIR /app
COPY services/auth/package.json ./package.json
RUN npm install --omit=dev
COPY services/auth/src ./src
EXPOSE 3001
CMD ["npm", "start"]
