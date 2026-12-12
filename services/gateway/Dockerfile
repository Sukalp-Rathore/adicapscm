FROM node:22-alpine
WORKDIR /app
COPY services/gateway/package.json ./package.json
RUN npm install --omit=dev
COPY services/gateway/src ./src
EXPOSE 3000
CMD ["npm", "start"]
